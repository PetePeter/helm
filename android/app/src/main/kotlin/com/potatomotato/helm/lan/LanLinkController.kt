package com.potatomotato.helm.lan

import com.potatomotato.helm.ble.HelmLink
import com.potatomotato.helm.ble.LinkState
import com.potatomotato.helm.ble.RANK_LAN
import com.potatomotato.helm.data.LanAddressStore
import java.net.InetSocketAddress
import java.net.Socket
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

/**
 * LanLinkController — decides WHEN the phone dials, and owns the attempt.
 *
 * [LanLinkSession] knows how to dial; this knows when it is worth doing. The two
 * are split because the "when" is all policy and the "how" is all sockets, and
 * only one of them needs a network to test.
 *
 * WHEN: a Bluetooth link has just come up. That is the moment the phone both
 * knows WHICH desktop it is talking to and has just been told where to reach it
 * (the address push rides the authenticated channel — see
 * MobileAddressAdvertiser). Dialling at any other time would be guessing.
 *
 * It ALSO retries on a backoff ([scheduleRetry]) — but only while the phone is
 * searching for a link at all ([allowRetry], driven by LinkEnergyPolicy). The
 * loop used to run forever whenever LAN was not the owner, which away from home
 * meant a dial a minute into a network that was not there. It is now bounded by
 * the search window, and silent while Bluetooth carries the link.
 *
 * What moves a Bluetooth-linked phone onto LAN is therefore an EVENT, not the
 * timer: a Wi-Fi, Ethernet or VPN network appearing ([NetworkWatcher]),
 * debounced so a burst of callbacks makes one attempt. That is the fix for the
 * phone stranded on Bluetooth because its one Bluetooth-triggered dial ran
 * before Wi-Fi was up. It also dials when a search starts ([resume]), whatever
 * the Bluetooth preference.
 *
 * The Bluetooth link is NOT torn down on success. It stays attached at its lower
 * rank so that LAN dropping is an instant handover rather than a reconnect —
 * see HelmLink's transports map.
 */
class LanLinkController(
    private val addresses: LanAddressStore,
    private val dialer: LanLinkSession.Dialer = tcpDialer(),
    /** Runs the blocking pump. Injected so a test never needs a thread pool. */
    private val runBlocking: (() -> Unit) -> Unit = { body -> Thread(body, "helm-lan").start() },
    /**
     * Runs a socket write. Injected so a test can observe the deferral. The
     * default is a single writer thread: Android forbids network I/O on the
     * main thread, and the app's calls arrive there — the transport must
     * absorb the caller's thread exactly as the BLE queue does.
     */
    runWrite: ((() -> Unit) -> Unit)? = null,
    /**
     * Delayed execution for the redial curve. Injected so a test can step the
     * schedule by hand; the default is a daemon thread, matching [runBlocking].
     */
    private val schedule: (delayMs: Long, action: () -> Unit) -> Unit =
        { delayMs, action -> Thread({ Thread.sleep(delayMs); action() }, "helm-lan-retry").apply { isDaemon = true }.start() },
    /**
     * Whether the user is letting the network carry the link — false under the
     * Bluetooth-only setting, and while a pairing over Bluetooth needs the line
     * (see HandPairing). Read at each decision rather than captured, so a
     * change takes effect on the next dial without re-wiring anything.
     *
     * Defaults to true: a build that never wires the setting dials as before.
     */
    private val allowDial: () -> Boolean = { true },
    /**
     * Whether the redial loop may run at all — true only while the phone is
     * SEARCHING for a link (see LinkEnergyPolicy). Read when a retry is
     * scheduled AND when it fires, so a loop already queued dies the moment
     * the search ends. It gates only the timer: a dial something asked for
     * (a network change, a Bluetooth link coming up, the user) always runs.
     *
     * Defaults to true: a build that never wires the policy redials as before.
     */
    private val allowRetry: () -> Boolean = { true },
    /** Connectivity callbacks; null in tests that are not about them. */
    private val network: NetworkWatcher? = null,
    private val log: (String) -> Unit = {},
) {
    private companion object {
        const val RETRY_MIN_MS = 15_000L
        const val RETRY_MAX_MS = 60_000L
        /** Lets a burst of callbacks (available, then addresses) settle into one dial. */
        const val NETWORK_SETTLE_MS = 2_000L
    }

    private val lock = Any()
    @Volatile private var session: LanLinkSession? = null

    /** True while the live LAN link is one the user asked to pair on, and that pairing is not finished. */
    @Volatile var pairing = false
        private set

    /** True while a dial is in flight, so stacked triggers make one attempt. */
    private var dialing = false

    /** The desktop the last dial was for — who a redial is for. */
    @Volatile private var lastMachineId: String? = null

    private var retryPending = false
    private var retryDelayMs = RETRY_MIN_MS
    @Volatile private var stopped = false
    private var networkDialPending = false

    private val writer: ExecutorService by lazy {
        Executors.newSingleThreadExecutor { runnable ->
            Thread(runnable, "helm-lan-writes").apply { isDaemon = true }
        }
    }
    private val runWrite: (() -> Unit) -> Unit =
        runWrite ?: { body -> writer.execute(body) }

    init {
        network?.start(::onNetworkChanged)
    }

    /** True while a LAN connection is up and carrying the link. */
    val connected: Boolean get() = session?.connected == true

    /**
     * Try to reach [machineId] over the network.
     *
     * A no-op when a LAN link is already up or a dial is already in flight:
     * the desktop refuses a second link from the same phone anyway, and two
     * phone-side sockets would race each other for the rank — the loser's
     * teardown detaching the winner's link was a real flap on hardware.
     *
     * Returns true when this call brought a LAN link up. The controller holds
     * ONE session, so callers walking several desktops stop at the first true.
     */
    fun tryConnect(machineId: String): Boolean = connect(machineId, replaces = false)

    private fun connect(machineId: String, replaces: Boolean): Boolean {
        // Quit can race a queued startup/retry dial; a stopped controller
        // must never open a socket nobody will close.
        if (stopped) return false
        if (!allowDial()) {
            // Remembered so switching back to Auto has a desktop to redial —
            // but never over one already chosen.
            if (lastMachineId == null) lastMachineId = machineId
            log("not dialling: switched off by preference, or a Bluetooth pairing is open")
            return false
        }
        val lan = dial(machineId, replaces)
        if (lan == null) {
            // A failed attempt is retried later — but never when there is
            // nothing to dial, which only a fresh address push can change.
            if (addresses.load(machineId).isNotEmpty()) scheduleRetry()
            return false
        }

        runBlocking {
            try {
                lan.pump()
            } finally {
                // Releasing only THIS rank is what lets Bluetooth — still
                // attached below — resume the instant this ends.
                endIfCurrent(lan)
            }
        }
        return true
    }

    private fun dial(machineId: String, replaces: Boolean): LanLinkSession? {
        val known = addresses.load(machineId)
        if (known.isEmpty()) return null
        return open(known, replaces) {
            // Recorded only for a desktop actually dialled: a trigger that
            // short-circuits above must not steal the redial target from the
            // desktop the live link belongs to.
            lastMachineId = machineId
        }
    }

    /**
     * Pair with a desktop at [address] — for when Bluetooth cannot reach it.
     * Replaces any live LAN link: pairing is the user choosing THIS desktop now.
     * The handshake finds no stored PSK for it and falls through to the six-digit
     * SAS, exactly as over Bluetooth. Never redials [address]: an unreachable one is
     * an answer the user needs to see, not something to retry in the background.
     *
     * The desktop the phone was on stays the redial target until [pairingDone], so a
     * pairing that comes to nothing leads back to it.
     */
    fun pairAt(address: String): Boolean {
        if (stopped) return false
        retryDelayMs = RETRY_MIN_MS
        val lan = open(listOf(address), replaces = true, forPairing = true)
        if (lan == null) {
            scheduleRetry()
            return false
        }
        runBlocking {
            try {
                lan.pump()
            } finally {
                endIfCurrent(lan)
            }
        }
        return true
    }

    /**
     * The pairing over the live link is finished. The link goes back to noticing a dead desktop
     * quickly, and a redial is for [machineId] from now on. Nothing on a link that was no pairing.
     */
    fun pairingDone(machineId: String) {
        if (!pairing) return
        pairing = false
        lastMachineId = machineId
        session?.pairingDone()
    }

    /**
     * The pairing over the live link came to nothing on this side: refused, cancelled, or no proof.
     * The desktop cannot see that and would hold the socket for minutes, with no way back to the old
     * desktop meanwhile. Closed behind the queued writes, so a refusal still reaches the desktop.
     */
    fun pairingFailed() {
        val ended = synchronized(lock) {
            if (!pairing) return
            pairing = false
            session ?: return
        }
        runWrite { ended.close() }
    }

    /**
     * [replaces] when the user chose this dial over the link that is up. Hanging up starts a search,
     * which dials at once, so the line is taken in the same step as the old link is given up.
     */
    private fun open(
        known: List<String>,
        replaces: Boolean,
        forPairing: Boolean = false,
        onDialled: () -> Unit = {},
    ): LanLinkSession? {
        val old: LanLinkSession?
        val mine: Boolean
        synchronized(lock) {
            mine = !dialing && (replaces || session?.connected != true)
            if (mine) dialing = true
            old = if (replaces) takeSession() else null
        }
        try {
            old?.let(::hangUp)
            if (!mine) return null
            onDialled()

            val lan = LanLinkSession(
                dialer = if (forPairing) dialer.forPairing() else dialer,
                onBytes = { bytes ->
                    HelmLink.onInboundProgress()
                    HelmLink.publishInbound(RANK_LAN, bytes)
                },
                onStateChange = { state ->
                    // Only ever reports on its OWN rank. Whether that is the link
                    // the phone is using is HelmLink's decision, not this one's.
                    HelmLink.publishState(RANK_LAN, state.toLinkState())
                },
                log = log,
            )

            // The session keeps the connection; a second handle to it here would
            // be a way to close it behind the session's back.
            if (lan.connect(known) == null) return null
            // Forbidden while it was dialling: attached now, it would take the line from a Bluetooth pairing.
            if (!forPairing && !allowDial()) {
                lan.close()
                return null
            }
            // Attached AFTER the socket is open, never before: a rank that is
            // registered but cannot carry bytes would silently swallow every send.
            synchronized(lock) {
                session = lan
                pairing = forPairing
                HelmLink.attach(
                    rank = RANK_LAN,
                    send = { data -> runWrite { lan.send(data) } },
                    pending = { lan.pendingBytes },
                )
            }
            retryDelayMs = RETRY_MIN_MS
            HelmLink.publishState(RANK_LAN, LinkState.Linked)
            log("LAN link is up; it now carries the link")
            return lan
        } finally {
            if (mine) synchronized(lock) { dialing = false }
        }
    }

    /**
     * Tear [lan] down only if it is still the current session. Its pump can
     * unwind AFTER a fresher dial has already taken over — releasing the rank
     * then would detach a live link, whose next write fails.
     */
    private fun endIfCurrent(lan: LanLinkSession) {
        synchronized(lock) {
            if (session !== lan) return
            session = null
            pairing = false
            HelmLink.detachRank(RANK_LAN)
            log("LAN link ended; Bluetooth resumes if it is still up")
        }
        // A phone whose only path was this socket has no link event coming to
        // re-trigger a dial — the redial loop is that event.
        scheduleRetry()
    }

    /**
     * Redial later — while a search is on ([allowRetry]) and never otherwise.
     * A loop queued before the search ended checks again when it fires, so it
     * ends with the search rather than one dial after it.
     */
    private fun scheduleRetry() {
        if (lastMachineId == null) return
        if (retryPending || stopped || !allowRetry()) return
        retryPending = true
        val delay = retryDelayMs
        retryDelayMs = minOf(retryDelayMs * 2, RETRY_MAX_MS)
        schedule(delay) {
            retryPending = false
            if (stopped || !allowRetry()) return@schedule
            // Read at fire time: a later dial may have linked another desktop.
            val machineId = lastMachineId ?: return@schedule
            dropIfOrphaned()
            if (connected) {
                scheduleRetry()
                return@schedule
            }
            if (HelmLink.owner.value != null) log("retry: dialing while BLE-owned")
            else log("retry: dialing while offline")
            tryConnect(machineId)
        }
    }

    /**
     * A Wi-Fi/Ethernet network appeared or changed addresses. Debounced: the
     * system reports available-then-link-properties in a burst, and each must
     * not become its own socket.
     */
    fun onNetworkChanged() {
        synchronized(lock) {
            if (stopped || networkDialPending || lastMachineId == null) return
            networkDialPending = true
        }
        schedule(NETWORK_SETTLE_MS) {
            synchronized(lock) { networkDialPending = false }
            val machineId = lastMachineId ?: return@schedule
            if (stopped) return@schedule
            dropIfOrphaned()
            if (connected) return@schedule
            log("network change: dialing")
            retryDelayMs = RETRY_MIN_MS
            tryConnect(machineId)
        }
    }

    /**
     * The link service (re)started. Dials every paired desktop regardless of
     * Bluetooth: with Bluetooth off by preference nothing else would. Also
     * recovers a socket the previous service orphaned by clearing HelmLink.
     * Stops at the first desktop that links: there is one session to hold.
     */
    fun resume(machineIds: Collection<String>) {
        if (stopped) return
        dropIfOrphaned()
        retryDelayMs = RETRY_MIN_MS
        for (machineId in machineIds) if (tryConnect(machineId)) return
    }

    /**
     * The user chose [machineId] in the desktops list: drop whatever LAN link
     * is up and dial that desktop. It also becomes who a redial is for, so a
     * drop comes back to the chosen desktop rather than the one it replaced.
     */
    fun switchTo(machineId: String): Boolean {
        if (stopped) return false
        lastMachineId = machineId
        retryDelayMs = RETRY_MIN_MS
        // With nothing to dial the line stays free for the search that hanging up starts.
        if (!allowDial() || addresses.load(machineId).isEmpty()) closeSession()
        return connect(machineId, replaces = true)
    }

    /**
     * A live session whose rank is no longer registered carries nothing, yet
     * blocks every dial as "already connected". Close it so the phone redials.
     */
    private fun dropIfOrphaned() {
        val orphan = synchronized(lock) {
            val current = session ?: return
            if (HelmLink.isAttached(RANK_LAN)) return
            session = null
            current
        }
        log("LAN socket was orphaned (rank detached); closing it to redial")
        orphan.close()
    }

    /** Drop any LAN link. Bluetooth takes over again on its own. */
    fun stop() {
        stopped = true
        network?.stop()
        closeSession()
    }

    /**
     * The user allowed or forbade the network (the Bluetooth-only setting).
     *
     * Forbidding DROPS a live socket rather than letting it run until it fails
     * on its own: the setting says which pipe is in use, and one that keeps
     * carrying traffic after being switched off makes the readout a lie.
     * Allowing redials the desktop the last attempt was for — without it the
     * user would have to wait for a Bluetooth reconnect to get the network back.
     *
     * Distinct from [stop], which is teardown and never resumes.
     */
    fun applyPreference(allowed: Boolean) {
        if (stopped) return
        if (!allowed) {
            log("the network was switched off by preference; dropping any LAN link")
            closeSession()
            return
        }
        val machineId = lastMachineId ?: return
        retryDelayMs = RETRY_MIN_MS
        tryConnect(machineId)
    }

    /** Close the live session, if any, and release the rank. Never throws. */
    private fun closeSession() {
        synchronized(lock) { takeSession() }?.let(::hangUp)
    }

    /** Caller holds [lock], and hangs up the session it gets after letting go of it. */
    private fun takeSession(): LanLinkSession? {
        val current = session
        session = null
        if (current != null) pairing = false
        return current
    }

    private fun hangUp(old: LanLinkSession) {
        old.close()
        HelmLink.detachRank(RANK_LAN)
    }
}

private fun LanLinkState.toLinkState(): LinkState = when (this) {
    LanLinkState.Idle -> LinkState.Disconnected
    LanLinkState.Dialling -> LinkState.Connecting
    LanLinkState.Connected -> LinkState.Linked
}

/**
 * A real TCP dialler.
 *
 * The connect timeout is short on purpose: away from home EVERY address in the
 * list is unreachable, and the user is waiting on a Bluetooth link that already
 * works. Failing fast costs nothing; a default connect timeout would stall the
 * attempt for the better part of a minute.
 */
/** ~128 KB in flight once Linux doubles it: enough for a fast LAN, honest on 5G. */
private const val SEND_BUFFER_BYTES = 64 * 1024

/** The desktop gives a pairing five minutes and says nothing meanwhile; this outlasts it. */
private const val PAIRING_READ_TIMEOUT_MS = 330_000

fun tcpDialer(
    connectTimeoutMs: Int = 1_500,
    /**
     * Three of the desktop's 30s pings and a margin: a link that has heard
     * nothing for this long is dead, and must drop to Bluetooth now rather than
     * when TCP gives up ten-plus minutes later.
     */
    readTimeoutMs: Int = 100_000,
    pairingReadTimeoutMs: Int = PAIRING_READ_TIMEOUT_MS,
): LanLinkSession.Dialer = TcpDialer(connectTimeoutMs, readTimeoutMs, pairingReadTimeoutMs, pairing = false)

private class TcpDialer(
    private val connectTimeoutMs: Int,
    private val readTimeoutMs: Int,
    private val pairingReadTimeoutMs: Int,
    private val pairing: Boolean,
) : LanLinkSession.Dialer {
    override fun forPairing(): LanLinkSession.Dialer =
        TcpDialer(connectTimeoutMs, readTimeoutMs, pairingReadTimeoutMs, pairing = true)

    override fun dial(host: String, port: Int): LanLinkSession.Connection {
        val socket = Socket()
        // A small send buffer makes the blocking write track the wire: with the
        // OS default (MBs) an upload over a slow 5G/VPN uplink "sends" the whole
        // file into the kernel at once and the progress bar sits at 100%. Set
        // before connect so the TCP window is sized from it.
        socket.sendBufferSize = SEND_BUFFER_BYTES
        socket.connect(InetSocketAddress(host, port), connectTimeoutMs)
        // Helm's frames are small and chatty during a handshake; Nagle would add
        // latency to every one of them for no benefit.
        socket.tcpNoDelay = true
        socket.soTimeout = if (pairing) pairingReadTimeoutMs else readTimeoutMs
        socket.keepAlive = true
        return object : LanLinkSession.Connection {
            override val input = socket.getInputStream()
            override val output = socket.getOutputStream()
            override fun close() = socket.close()
            override fun pairingDone() {
                socket.soTimeout = readTimeoutMs
            }
        }
    }
}
