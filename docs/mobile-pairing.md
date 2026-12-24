# Mobile device pairing

How a phone becomes a trusted device, how that trust survives restarts, and how it
is taken away again.

Companion documents: [mobile-secure-channel.md](mobile-secure-channel.md) (the
handshake itself), [mobile-ble-transport.md](mobile-ble-transport.md) (the radio),
[fleet.md](fleet.md) (the peer equivalent this mirrors).

## The short version

`MobilePairing` **is not a crypto state machine**. `SecureChannel` already performs
the entire SAS exchange — X25519 commit/reveal, the six-digit comparison, the
confirm-MAC and the derived PSK — over an abstract `BytePipe`, and the Kotlin
client asserts against committed vectors for exactly those bytes.

So pairing runs over the **same handshake as every other connection**. The only
difference between pairing and reconnecting is whether a PSK is supplied:

| | PSK passed to `SecureChannel` | SAS shown? |
|---|---|---|
| First pairing | none | yes — the user compares six digits |
| Every reconnect | the stored PSK | no |

A second pairing exchange would fork the wire format, and a cross-language wire
mismatch does not fail loudly — it fails as *"pairing just never works"*. That is
the single most expensive failure mode in this project, so there is one handshake
and one set of vectors.

> The `CTL` characteristic (`…0004`) is declared in `ble/characteristics.ts` and
> is **reserved but unused**. An earlier design carried pairing on it. Do not
> remove the UUID — churning the characteristic map is itself a wire break.

## Over LAN

When the desktop's radio cannot hear the phone, the same handshake runs over a
dedicated LAN pairing port instead — see
[mobile-lan-transport.md](mobile-lan-transport.md#pairing-over-lan-has-its-own-port).

## Role flip

Helm is the BLE **central**; the phone is the **peripheral**. Pairing mode is
therefore entered *on the phone* (it starts advertising) and Helm scans for it.
The desktop button says "Pair a phone" but the user's next action is on the
handset — the tab copy says so explicitly, or the user waits for a button that
does not exist on this side.

## The flow

```mermaid
sequenceDiagram
    actor User
    participant Tab as MobileTab
    participant MP as MobilePairing
    participant SC as SecureChannel
    participant Phone

    User->>Phone: enter pairing mode (starts advertising)
    User->>Tab: "Pair a phone"
    Tab->>MP: start()
    Note over MP: single-in-flight · TTL · attempt cap
    MP->>SC: open(pipe, role=initiator, NO psk)
    SC<<->>Phone: HELLO / RESPONSE / REVEAL / CONFIRM
    SC-->>MP: sas, peerMachine
    MP-->>Tab: state = awaiting-sas
    Tab->>User: shows six digits
    User->>Tab: Confirm (codes match)
    Tab->>MP: confirm(true)
    MP->>SC: confirmSas(true)
    SC->>Phone: PING (this end confirmed)
    User->>Phone: They match
    Phone->>SC: PING (the phone confirmed)
    MP->>MP: ATOMIC persist: device record + PSK
    MP-->>Tab: state = paired
```

Reject, cancel, expiry, a lost link or any persist failure all end the same way:
**nothing is written at all**.

## Both ends confirm before the key is stored

Each end stores the key only when its own user confirmed **and** the other end is
known to have confirmed, in either order. The proof is the first authenticated
DATA or PING frame: `SecureChannel` refuses to send either before its own SAS
confirm. A PONG is no proof, because the channel answers a PING by itself. Both
ends send a PING the moment their user confirms, so nobody waits for the 30 s
keepalive. There is no wire change.

Storing on the local confirm alone left a key on one side when the link died in
between. Every later handshake then failed with "Peer confirmation MAC failed",
and pairing a known phone again could replace its good key with a dead one.

On the phone (`PairingController`):

- A link that ends after the confirm here and before the desktop's shows a
  failure page: nothing was stored, pair again. Cancelling is not a failure.
- A desktop that fails its key proof is retried quietly. After five failures in a
  row of the same desktop the phone says so once; the page returns only after that
  desktop linked again (or the app restarted). The key is never dropped by itself.
- *Pair over Wi-Fi* does not offer a stored key, so it repairs a desktop that lost
  its half. The old key stays until the new one replaces it. A link that comes
  back by itself always uses the stored key.
- A Wi-Fi pairing that fails, is refused or finds nobody leads back to the desktop
  the phone was on. The typed address is never redialled, and a redial never
  interrupts a pairing. The failure page goes away once that desktop is linked again.

## Pairing a known computer again over Bluetooth

Over Bluetooth the computer calls the phone, and nothing on the wire says whether it wants to pair or
to link again. So the user's tap decides (`HandPairing`): *Pair a desktop* or *Advertise again* opens
a pairing, and while it is open a Bluetooth link gets no stored key. It ends in the six digits or in
nothing. The old key is replaced only when both ends confirmed.

- Decided once per link, when it arrives. A link that is already shaking hands keeps its rule.
- It ends with a working link, a refusal, a cancel, a link that ends after the digits were shown,
  leaving the page or the app, Bluetooth going off, the link service stopping, a Wi-Fi pairing, or
  after 5 minutes. Digits on screen may finish: they get 5 minutes of their own. It lives in memory only.
- The screen stays on while the page waits and while the digits are shown: a screen that times out would
  count as leaving the app. Locking the phone by hand still ends a waiting pairing.
- A caller that fails before the digits does not end it: another known computer may call first.
- While it is open the phone dials no known computer by itself, because Wi-Fi would take the line from
  Bluetooth. Every end without a working link hangs up and starts the search again.
- It does not start while Wi-Fi carries the link: Bluetooth is off then, and that link stays as it is.
- While it is open, a known computer cannot link again over Bluetooth, and after its failed try it may
  ignore the phone for up to a minute.
- Arming only the desktop is not enough for a phone that still has a key; the tap on the phone is needed.

**An attacker nearby** can call while the pairing is open, under any computer's name, and make the phone
show digits. No desktop shows the same ones; relaying to the real desktop gives two different codes,
with a chance of one in a million per try, and one tap allows one look at digits. Failed key proofs
never open a pairing and never drop a key. What remains: a user who confirms without comparing, as in
any first pairing, and somebody who blocks the line so that no pairing succeeds.

## Identity is `machineId`, never the BLE address

Android rotates a peripheral's advertised address for privacy. Keying the registry
on it would fork a duplicate entry — and orphan the PSK — the first time the OS
rotated it. `machineId` is generated once by the phone app and bound into the
handshake transcript, so it survives rotation and reconnects.

`deviceId` is retained only as a last-seen scanning hint.

This is the same failure the fleet registry actually hit: its loader silently
dropped `machineId`, so re-pairing forked duplicates. One shared sanitizer
(`mobile-device-sanitize.ts`) serves both the YAML loader and `importAll`, which
makes that class of drift structurally impossible. `tests/mobile-device-store.test.ts`
round-trips the store through YAML and asserts no field is lost.

## The phone names itself

A BLE pairing can carry the advertised name; a LAN pairing carries none, so the
record's `name` falls back to the `machineId` UUID. On every link up the phone
sends the reserved `__device_info__` call with `{ name }` — the user-set device
name, else maker + model, else "Android phone" (`phoneDisplayName`,
`PhoneIdentity.kt`). The gate answers it in-gate and
`MobileDeviceStore.adoptReportedName` keeps it **only over the machineId
fallback**, so a rename on the desktop always wins. The name is phone-authored,
so it is treated as untrusted: control characters stripped, whitespace collapsed,
64-character cap.

## Permissions: Bluetooth only where it is used

The app's startup gate asks for notifications only. The Bluetooth grant is the
third gate on the peripheral (`bluetoothRadioAllowed`: transport preference ×
energy phase × `BluetoothAccess.granted`) and is requested from the pairing
screen's "Pair over Bluetooth" action. Without it the link service still runs
and the LAN dialler carries the link, so pairing over Wi-Fi never shows a
Bluetooth prompt. The Wi-Fi field hints the format it needs: `IP:port`.

## Data sent before the desktop confirms

Whichever side confirms the SAS first may start talking at once — the phone asks
for the session list the moment it goes Linked. The desktop's `SecureChannel`
holds that data across its own SAS prompt and hands it to the **first `message`
listener**, not to whoever is listening at `confirmSas` time: `MobilePairing`
confirms before the link manager adopts the channel, and flushing at confirm
dropped the request, so the list only arrived after the phone's 10 s request
deadline plus a retry.

## Atomic finalize

`MobilePairing.finalize()` mirrors `PeerPairing.tryFinalize()`: write the device
record, then the PSK, and on **any** failure roll back everything this attempt
wrote — removing a fresh record, or restoring a prior one's fields. A half-paired
device that has a record but no usable key is worse than no device at all, because
it looks trusted.

## The link is lent, never given

`MobilePairing` closes **channels**, never connections — it has no idea what a
transport is, and that ignorance is what keeps it honest. So a link offered to it
stays owned by `MobileLinkManager`, which records the loan and bounds it.

```mermaid
graph TD
    OFFER[identify: pairing armed] -->|offerLink taken| HOLD[holdForPairing<br/>remember link + deadline]
    HOLD --> PAIRED[state 'paired' → adoptPaired]
    HOLD --> ENDED[state failed/idle<br/>cancel · SAS rejected · expired]
    HOLD --> TTL[deadline fires<br/>attempt never settled]
    PAIRED --> OCCUPY[occupy — the link is kept]
    ENDED --> REFUSE[refuse → transport.reject → rescan]
    TTL --> REFUSE
```

Both halves are load-bearing. Without the release, a cancelled flow left the
channel closed but the connection up: no disconnect event, so `BleLinkClient`
never rescanned and its single active-link slot was held until Helm restarted.
Without the deadline, the same wedge happened to a phone that connected and then
went quiet — `reapExpired` is lazy, running only when the next call arrives, so
an abandoned attempt announces nothing on its own. `adoptPaired` is the one exit
that keeps the link, and it drops it explicitly if it cannot.

## Storage

Split exactly like the fleet, both under the per-user app-data config dir
(invariant 4 — never the repo tree):

| File | Contents | Mode |
|---|---|---|
| `mobile-devices.yaml` | the registry — `pskRef` references only, no secrets | default |
| `mobile-secrets.yaml` | pairing PSKs, base64. The ONLY place they exist | `0600` |

The mobile stores are separate instances from the fleet's: a revoked phone must
never be able to take a peer's trust with it.

## Authorisation and revocation

Deny-by-default. A newly paired phone has an empty `allow` list — it can connect
and do nothing until the user grants globs in the tab. An unknown device, a
disabled device, or an empty list all deny everything.

Revocation is **immediate**, not at next reconnect:

```mermaid
graph LR
    R[Revoke] --> A[remove device record]
    R --> B[remove PSK by pskRef]
    R --> C[drop the live BLE link]
    A --> D[inbound calls now match nothing<br/>→ same uniform denial as any unknown caller]
```

Disabling (`enabled: false`) is the reversible form: it drops the live link and
denies every inbound call, but keeps the record and the PSK so the user can turn
the phone back on without pairing again.

## Many desktops, one link

Because both registries are keyed on `machineId`, one phone can hold keys for
several desktops at once. Nothing special makes that work and nothing enforces
the "one at a time" half either — it falls out of the transport: the phone is
the **peripheral** and only advertises, the desktop is the **central** and
initiates, so whichever desktop connects first owns the link, the phone stops
advertising, and a second central is disconnected on arrival.

The phone surfaces this on its **Desktops** screen (see
[mobile-app.md](mobile-app.md)). Two consequences worth stating:

- The desktop's `machineId` is a random UUID and the protocol carries **no
  friendly name**, so the nickname on each row is stored on the phone alone. It
  is a label, not a secret, and is kept in the clear beside the sealed PSK.
- A desktop that loses its identity file — a reinstall that wipes the per-user
  config dir — comes back as a **new** `machineId`. The phone sees an unknown
  desktop and asks for the SAS again; the old row survives as a pairing that can
  never connect, and forgetting it is the cure.

Deny messages stay **uniform**, so a device can never probe what exists.

## Module map

| Module | Role |
|---|---|
| `src/types/mobile-device.ts` | the `MobileDevice` record |
| `src/mobile/mobile-device-store.ts` | registry + authorisation (mirrors `PeerConfigManager`) |
| `src/mobile/mobile-device-sanitize.ts` | the ONE sanitizer for persisted entries |
| `src/mobile/mobile-device-persistence.ts` | both YAML files |
| `src/mobile/mobile-pairing.ts` | the coordinator + trust lifecycle |
| `src/electron/ipc/mobile-handlers.ts` | the `mobile:*` channels |
| `renderer/composables/useMobileDevices.ts` | the reactive mirror |
| `renderer/components/settings/pages/MobileTab.vue` | Settings → Mobile |
| `renderer/components/modals/MobilePairingDialog.vue` | the SAS comparison dialog |

Secrets never cross the IPC boundary: the registry is secret-free by construction,
and the pairing state carries only the SAS digits — a KDF *output*, safe to show.

## Not yet wired

The BLE transport has no owner yet, so `MobilePairing` is constructed without
`dropLink`/`isOnline` and every device reads as offline. `BleLinkClient` also
connects to the first peripheral advertising the Helm service and has no
device-id filter, so reconnect-to-a-known-phone is still to come. A later plan
owns the client lifecycle and feeds links in via `offerLink()`.
