package com.potatomotato.helm.telecom

import com.potatomotato.helm.voice.CallRefusal

/**
 * Whether calls go through Telecom, from what the DEVICE can do and never from
 * a refused call: a phone's real "busy" must not fall through to a call outside
 * Telecom, which the car could not mute or hang up.
 *
 * Android 10 ignores the phone account of a device that is not voice capable.
 * Newer versions may take it; [accountRegistered] is their answer, null where
 * Android cannot be asked (before 13).
 */
fun callsUseTelecom(voiceCapable: Boolean, accountRegistered: Boolean?): Boolean =
    voiceCapable || accountRegistered == true

/**
 * Why Telecom will not permit a call. It says only "no", the same for a second
 * call as for an account it never registered or a policy; the user is told of
 * another call only when one is known.
 */
fun telecomRefusal(ownCall: Boolean, otherCall: Boolean): CallRefusal =
    if (ownCall || otherCall) CallRefusal.Busy else CallRefusal.Unavailable
