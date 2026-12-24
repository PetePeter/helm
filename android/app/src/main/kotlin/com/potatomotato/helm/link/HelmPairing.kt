package com.potatomotato.helm.link

import android.bluetooth.BluetoothManager
import android.content.Context
import android.os.SystemClock
import com.potatomotato.helm.ble.BluetoothAccess
import com.potatomotato.helm.ble.HelmLink
import com.potatomotato.helm.ble.LinkScheduler
import com.potatomotato.helm.ble.LinkState
import com.potatomotato.helm.ble.RANK_BLE
import com.potatomotato.helm.ble.RANK_LAN
import com.potatomotato.helm.lan.AndroidNetworkWatcher
import com.potatomotato.helm.lan.LanLinkController
import com.potatomotato.helm.lan.NetworkWatcher
import com.potatomotato.helm.data.DeviceKeyStore
import com.potatomotato.helm.data.FileChatStore
import com.potatomotato.helm.data.LanAddressStore
import com.potatomotato.helm.data.PrefsTransportPreferenceStore
import com.potatomotato.helm.data.TransportPreferences
import com.potatomotato.helm.data.PrefsLanAddressStore
import com.potatomotato.helm.data.PairedDesktop
import com.potatomotato.helm.data.PhoneIdentity
import com.potatomotato.helm.data.PrefsBroadcastStore
import com.potatomotato.helm.data.PrefsPlanChatStore
import com.potatomotato.helm.data.PrefsUnreadStore
import com.potatomotato.helm.data.PskStore
import com.potatomotato.helm.data.pairedDesktops
import com.potatomotato.helm.data.phoneDisplayName
import com.potatomotato.helm.log.HelmLog
import com.potatomotato.helm.notify.AndroidNotifications
import com.potatomotato.helm.notify.IncomingRing
import com.potatomotato.helm.voice.VoiceCallService
import com.potatomotato.helm.save.AndroidArtifactFiles
import com.potatomotato.helm.save.AndroidAttachmentPreviews
import com.potatomotato.helm.save.AndroidAttachmentStaging
import com.potatomotato.helm.notify.FileNotificationSettings
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File

/**
 * HelmPairing — where the radio meets the handshake.
 *
 * Process-scoped for the same reason [HelmLink] is: there is exactly one radio,
 * one link and one pairing at a time. It holds no logic of its own — every
 * decision belongs to [PairingController], which is why that class knows nothing
 * about Android and can be tested without a device.
 *
 * ```mermaid
 * graph LR
 *     GATT[BleLinkSession] --> HL[HelmLink<br/>whole messages]
 *     HL --> HP[HelmLinkPipe<br/>BytePipe]
 *     HP --> SC[SecureChannel<br/>responder]
 *     SC --> PC[PairingController<br/>state + PskStore]
 *     PC --> UI[PairingScreen]
 * ```
 */
object HelmPairing {
    private val scope = CoroutineScope(SupervisorJob())

    private var controller: PairingController? = null
    private var pipe: HelmLinkPipe? = null
    private var store: PskStore? = null
    private var lanAddresses: LanAddressStore? = null
    private var lan: LanLinkController? = null

    /** Which desktop the user chose to use, dialled first when several are paired. */
    private var chosen: android.content.SharedPreferences? = null
    private var started = false

    /**
     * A LAN address list that arrived before pairing had a desktop to file it
     * under. Drained by [refreshDesktops] the moment one exists.
     */
    private var pendingLanAddresses: List<String>? = null

    private val _desktops = MutableStateFlow<List<PairedDesktop>>(emptyList())

    /**
     * Every desktop this phone holds a key for, live one first.
     *
     * A flow rather than a function the screen calls: which desktop is linked
     * changes with the radio, not with navigation, so a screen that read it once
     * on arrival would show a stale dot for as long as it stayed open.
     */
    val desktops: StateFlow<List<PairedDesktop>> = _desktops.asStateFlow()

    /**
     * What the app talks to once the handshake is done. It sends through [send],
     * so it inherits the rule that nothing leaves the phone before the link is
     * authenticated — there is no second way out.
     */
    val client = HelmClient(
        send = ::send,
        scheduler = CoroutineScheduler(scope),
        monotonicNow = SystemClock::elapsedRealtime,
    )

    /** Where [energy]'s timer really runs; needs a Context, so [init] supplies it. */
    private var energyTimer: LinkScheduler = LinkScheduler { _, _ -> }

    /**
     * Which radios are worth powering right now. Built with the object rather
     * than in [init] so the link service can read its phase whenever it starts;
     * until [init] starts it, it reports searching — both radios, the behaviour
     * of a build without a policy.
     */
    val energy = LinkEnergyPolicy(
        scheduler = { delayMs, action -> energyTimer.schedule(delayMs, action) },
        log = { message -> HelmLog.i(HelmLog.WIRE, message) },
    )

    /** Drops the Bluetooth link and advertises again. Set by the link service while it lives. */
    @Volatile var hangUpBluetooth: () -> Unit = {}

    private val hand = HandPairing(
        scheduler = CoroutineScheduler(scope),
        now = SystemClock::elapsedRealtime,
        onEnded = {
            HelmLog.i(HelmLog.CHANNEL, "the pairing started by hand over Bluetooth is over")
            hangUpBluetooth()
            rearm("the Bluetooth pairing ended")
        },
    )

    /** Whether a Bluetooth pairing the user started is open. */
    val handPairingOpen: StateFlow<Boolean> = hand.open

    /** What the pairing screen renders. Idle until the first link comes up. */
    val state: StateFlow<PairingState>
        get() = requireController().state

    /** Called once from [com.potatomotato.helm.HelmApp]. */
    fun init(context: Context) {
        if (started) return
        started = true
        HelmLink.onInboundProgress = client::onInboundProgress
        // The notification surface and its stored setting both need a Context, so
        // they are attached here rather than constructed with the client — the
        // same shape as HelmLink.sender. Settings first: the router adopts what
        // the user chose before any alert can arrive to be judged against it.
        client.sessions.alerts.useSettings(FileNotificationSettings(File(context.filesDir, NOTIFY_DIRECTORY)))
        client.sessions.alerts.port = AndroidNotifications(context)
        val ring = IncomingRing(context)
        client.sessions.ringer = { record -> ring.ring(record) { client.sessions.alerts.onAlert(record) } }
        client.sessions.transferrer = { VoiceCallService.transfer(context, it.fromSessionId, it.sessionId, it.text) }
        // The unread counts, persisted the same late way: the store needs a
        // Context and the client above predates one.
        client.sessions.chats.useUnreadStore(PrefsUnreadStore(context))
        // A broadcast the last process sent without learning its fate.
        client.broadcast.useStore(PrefsBroadcastStore(context))
        client.planChat.state.useStore(PrefsPlanChatStore(context))
        // The threads and their catch-up cursor, restored before the link comes
        // up so the first link-up report asks Helm for only the gap.
        client.sessions.chats.useChatStore(FileChatStore(File(context.filesDir, CHAT_STORE_FILE)))
        // The machineId the desktop prefixes onto an echoed reply's originId —
        // without it this phone cannot recognise its own words in a replay.
        client.machineId = PhoneIdentity.machineId(context)
        client.deviceName = phoneDisplayName(context)
        client.linkedDesktop = { (controller?.state?.value as? PairingState.Linked)?.desktopId.orEmpty() }
        // Where a pulled chat file lands. Downloads, like an artifact download:
        // a file the user cannot find in the place they look for files has not
        // really arrived. Attached late for the same Context reason as above.
        client.artifacts.saveAttachment = AndroidArtifactFiles(context)::save
        client.artifacts.savePreviewAttachment = AndroidAttachmentPreviews(context)::save
        // Where the attach toolbar's greying reads the negotiated protocol from.
        // A lookup, not a captured number: the version changes when the transport
        // swaps, and a stale 4 would offer uploads to a desktop that has none.
        client.walkthrough.negotiatedProtocol = { controller?.protocolVersion ?: 0 }
        client.artifacts.negotiatedProtocol = { controller?.protocolVersion ?: 0 }
        // Staging copies a pick into a Context-owned cache dir; the stream port
        // is what an upload attempt reopens it with. Both need the Context, so
        // they attach here like saveAttachment above.
        val staging = AndroidAttachmentStaging(context)
        client.artifacts.stageAttachment = staging::stage
        client.artifacts.openStagedAttachment = staging::open
        val keys = DeviceKeyStore(context)
        store = keys
        chosen = context.applicationContext.getSharedPreferences(CHOSEN_PREFS, Context.MODE_PRIVATE)
        // Where the desktop says it can be reached (P-0752). Keyed on the LIVE
        // desktop, because that is the only one that could have sent it — and
        // an address is only ever believed when it arrives over the
        // authenticated channel this callback hangs off.
        val addresses = PrefsLanAddressStore(context)
        lanAddresses = addresses
        // The user's transport choice, adopted before anything dials so a
        // Bluetooth-only phone never makes one attempt it was told not to.
        TransportPreferences.bind(PrefsTransportPreferenceStore(context))
        // The policy's one timer is an alarm, because it is what turns the
        // advertiser off and must fire on a sleeping phone; see AlarmLinkScheduler.
        energyTimer = AlarmLinkScheduler(context)
        val policy = energy
        val watcher = AndroidNetworkWatcher(context.applicationContext)
        lan = LanLinkController(
            addresses = addresses,
            allowDial = { TransportPreferences.preference.value.allowsLan && !hand.holdsLine() },
            allowRetry = { policy.phase.value.lanRetry },
            // A network appearing is when a dial can first succeed, and a
            // reason to search again for a phone that had given up. Only its
            // APPEARING re-arms: see NetworkWatcher for why not every change.
            network = object : NetworkWatcher {
                override fun start(onChange: () -> Unit, onAppeared: () -> Unit) {
                    watcher.start(onChange) {
                        policy.rearm("a network appeared")
                        onAppeared()
                    }
                }

                override fun stop() {
                    watcher.stop()
                }
            },
            log = { message -> HelmLog.i(HelmLog.WIRE, message) },
        )
        // A search dials every paired desktop once, at once; the controller's
        // own backoff carries it for as long as the search lasts. This is also
        // the startup dial for a phone whose only path is the network (the VPN
        // case), which never sees a Bluetooth link-up to trigger one.
        policy.onSearchStarted = {
            scope.launch(Dispatchers.IO) { lan?.resume(chosenFirst(keys.pairedMachineIds())) }
        }
        scope.launch {
            TransportPreferences.preference.collect { if (!it.allowsBluetooth) hand.end() }
        }
        // A change has to reach the live socket: gating the next dial alone
        // would leave a LAN link running for hours after it was switched off.
        scope.launch {
            TransportPreferences.preference
                .map { it.allowsLan }
                .distinctUntilChanged()
                .collect { allowed -> withContext(Dispatchers.IO) { lan?.applyPreference(allowed) } }
        }
        client.onLanAddresses = { pushed ->
            val desktopId = (controller?.state?.value as? PairingState.Linked)?.desktopId
            if (desktopId == null) {
                // HELD, NOT DROPPED. The desktop advertises its addresses the
                // moment IT adopts the link, which during a first pairing is
                // before this phone's user has tapped "They match" — so the
                // list routinely lands while the state is still Comparing and
                // there is no desktop id to file it under yet.
                //
                // This used to be discarded, on the reasoning that the push
                // repeats. It does not: it repeats on the desktop's `online`
                // event, i.e. the NEXT reconnect. So a freshly paired phone
                // could finish pairing having never learned an address, and the
                // first walk out of Bluetooth range dropped it to nothing with
                // no LAN to fall back to. Observed on real hardware, minutes
                // after a successful pairing.
                pendingLanAddresses = pushed
                HelmLog.i(HelmLog.WIRE, "held a LAN address list until pairing names a desktop")
            } else {
                fileLanAddresses(desktopId, pushed)
            }
        }
        controller = PairingController(
            store = keys,
            machineId = PhoneIdentity.machineId(context),
            scheduler = CoroutineScheduler(scope),
            onInbound = client::onInbound,
            hand = hand,
            // LAUNCHED, not inline: onEstablished fires from inside the channel's
            // own machinery, and sending bytes back into it from that stack frame
            // is re-entrancy the channel never promised to survive.
            onLinked = {
                (controller?.state?.value as? PairingState.Linked)?.let { lan?.pairingDone(it.desktopId) }
                scope.launch {
                    client.onLinkUp()
                    client.broadcast.refreshPreview()
                }
            },
        )

        // Now, not when the collector below first runs: PairingGate takes a restored home screen whose
        // desktop is not in this list for an unpaired one.
        refreshDesktops()

        // A handshake belongs to ONE TRANSPORT, not merely to one connection.
        // A swap from Bluetooth to LAN means the desktop has opened a brand new
        // SecureChannel over the new pipe, so the old session must be torn down
        // even though the link never went "down" from the app's point of view.
        //
        // SYNCHRONOUS, not a flow collector. The desktop sends its HELLO the
        // instant it accepts the new transport, and a coroutine that has not run
        // yet leaves the OLD channel's collector in place to eat it — and to
        // answer it with the old session's keys down the new socket. Observed on
        // real hardware as "Peer confirmation MAC failed". See HelmLink.
        HelmLink.onLinkChanged = { owner, linkState ->
            if (linkState == LinkState.Linked && owner != null) attach() else detach()
        }

        // One dial attempt per Bluetooth link, off the main thread. Only from
        // BLUETOOTH: dialling in response to the LAN link coming up would be
        // dialling because we just dialled.
        scope.launch {
            combine(HelmLink.state, HelmLink.owner) { linkState, owner -> linkState to owner }
                .distinctUntilChanged()
                .collect { (linkState, owner) ->
                    if (linkState == LinkState.Linked && owner == RANK_BLE) {
                        val desktopId = (controller?.state?.value as? PairingState.Linked)?.desktopId
                        if (desktopId != null) scope.launch(Dispatchers.IO) { lan?.tryConnect(desktopId) }
                    }
                }
        }

        // The desktops list is derived from the pairing state, so it follows it
        // rather than being poked from every place that could change it: a new
        // pairing, a dropped link and a revocation all land here as one update.
        scope.launch { requireController().state.collect { refreshDesktops() } }

        // The policy follows the AUTHENTICATED link, not the transport: Bluetooth
        // is only stood down once a LAN handshake has actually finished.
        scope.launch {
            combine(requireController().state, HelmLink.owner) { pairing, owner ->
                if (pairing is PairingState.Linked) owner else null
            }
                .distinctUntilChanged()
                .collect { owner -> policy.onLink(owner) }
        }
        policy.start()
    }

    /**
     * Something makes trying worthwhile again: the app was opened, the user
     * tapped retry, pairing was asked for. Nothing while a link is up.
     */
    fun rearm(why: String) = energy.rearm(why)

    /**
     * Drop the LAN link on purpose — the quit path only. The controller is NOT
     * stopped on service teardown or backgrounding: those must keep LAN up
     * (that is the point of backgrounding), and its non-daemon pump thread
     * holds the process open after finish() if nobody closes the socket.
     */
    /**
     * The link service (re)started. That is a reason to search: a restarted
     * service with Bluetooth off by preference otherwise made zero LAN attempts
     * for hours (process-lifetime init had already run, and nothing
     * Bluetooth-side would ever fire). The search dials LAN whatever the
     * Bluetooth preference or state.
     */
    fun onLinkServiceStarted() = rearm("the link service started")

    fun stopLan() {
        lan?.stop()
    }

    fun confirm(matches: Boolean) = requireController().confirm(matches)

    fun cancel() = requireController().cancel()

    /**
     * The user asked to pair over Bluetooth; see [HandPairing]. Not while Wi-Fi carries the link or
     * Bluetooth may not run: nobody could call, and the old computers would wait for nothing.
     */
    fun startHandPairing(context: Context) {
        val radioOn = context.getSystemService(BluetoothManager::class.java)?.adapter?.isEnabled == true
        val possible = radioOn && BluetoothAccess.granted.value &&
            TransportPreferences.preference.value.allowsBluetooth && energy.phase.value != LinkEnergyPolicy.Phase.OnLan
        if (possible) hand.start() else hand.end()
    }

    /** The user left the pairing page or the app. */
    fun leaveHandPairing() = hand.leave()

    /** Bluetooth is gone, so no pairing can come over it. */
    fun endHandPairing() = hand.end()

    fun dismissFailure() = requireController().dismissFailure()

    fun forget(desktopId: String) {
        requireController().forget(desktopId)
        client.forgetDesktop(desktopId)
        // A forgotten desktop leaves nothing behind, addresses included.
        lanAddresses?.forget(desktopId)
        // forget() only moves the pairing state when the REVOKED desktop is the
        // live one, so the row must be dropped here too.
        refreshDesktops()
    }

    /**
     * Use [desktopId] from now on: remembered, so it is dialled first after a
     * restart too, and switched to at once over the network. With two desktops
     * on the LAN this is the only way to say which one the phone talks to.
     */
    /**
     * Pair over Wi-Fi with the desktop at [address] (host, or host:port). A bare
     * host means the desktop's first-pairing port: its phone port plus one. A key
     * already held for that desktop is not used, so this also repairs a broken pairing.
     */
    fun pairAt(address: String) {
        val target = if (':' in address) address else "$address:$PAIRING_PORT"
        // Settled, not ended: the search that follows an end would race this dial for the line.
        val wasByHand = hand.open.value
        hand.settle()
        scope.launch(Dispatchers.IO) {
            if (lan?.pairAt(target) != true && wasByHand) rearm("nobody answered at the typed address")
        }
    }

    fun use(desktopId: String) {
        chosen?.edit()?.putString(CHOSEN_KEY, desktopId)?.apply()
        scope.launch(Dispatchers.IO) { lan?.switchTo(desktopId) }
    }

    private fun chosenFirst(ids: Collection<String>): List<String> {
        val pick = chosen?.getString(CHOSEN_KEY, null)
        return ids.sortedByDescending { it == pick }
    }

    /** Blank clears the nickname and returns the row to its derived default. */
    fun rename(desktopId: String, label: String) {
        store?.setLabel(desktopId, label)
        refreshDesktops()
    }

    private fun refreshDesktops() {
        val keys = store ?: return
        val linked = (controller?.state?.value as? PairingState.Linked)?.desktopId
        // The pairing state drives this, so it is also where a held address
        // list learns whose it is — a first pairing reaches Linked here.
        val held = pendingLanAddresses
        if (linked != null && held != null) {
            pendingLanAddresses = null
            fileLanAddresses(linked, held)
        }
        _desktops.value = pairedDesktops(keys, linked)
    }

    /** Store an address list against its desktop and try it immediately. */
    private fun fileLanAddresses(desktopId: String, pushed: List<String>) {
        lanAddresses?.save(desktopId, pushed)
        // The FIRST list a phone ever receives arrives after the Bluetooth link
        // came up, so waiting for the next link would leave LAN unused for a
        // whole session.
        scope.launch(Dispatchers.IO) { lan?.tryConnect(desktopId) }
    }

    /** False when there is no authenticated link to carry the message. */
    fun send(message: ByteArray): Boolean = requireController().send(message)

    private fun attach() {
        detach()
        // Bound to the transport that just took the link — the channel above
        // must read only its bytes, never another transport's tail.
        val rank = HelmLink.holderRank ?: return
        val pairAfresh = rank == RANK_LAN && lan?.pairing == true
        val onEnded = { if (pairAfresh) lan?.pairingFailed() }
        pipe = HelmLinkPipe(scope, rank, onEnded).also { requireController().attach(it, pairAfresh, overBluetooth = rank == RANK_BLE) }
    }

    private fun detach() {
        pipe?.close()
        pipe = null
        // Anything still waiting on the old link will never be answered over it.
        client.onLinkLost()
    }

    private fun requireController(): PairingController =
        controller ?: error("HelmPairing.init has not been called")

    private const val CHOSEN_PREFS = "helm_desktop_choice"
    private const val CHOSEN_KEY = "chosen_desktop"
    /** Desktop default phone port 47475 plus one — see mobilePairingPort on the desktop. */
    private const val PAIRING_PORT = 47476

    /** Alongside the log, under the app's own files — never shared storage. */
    private const val NOTIFY_DIRECTORY = "notify"
    private const val CHAT_STORE_FILE = "chat-threads.json"
}
