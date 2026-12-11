package io.hiday.app.offline

import io.hiday.app.net.ApiError

/// What the server decided about a request: the desktop's `serverVerdict`
/// (ADR-0025), so a queued action leaves the queue for the same reasons on
/// every app.
sealed class ServerVerdict {
    /// It landed.
    data object Accepted : ServerVerdict()

    /// Refused, and refused identically however many times it is asked.
    data class Rejected(val message: String) : ServerVerdict()

    /// Nothing was decided. `backOff` when the server answered and asked to
    /// be left alone (5xx, 429); not for a request that never reached it,
    /// where the next poll is the only way to notice the connection is back.
    data class Undecided(val backOff: Boolean) : ServerVerdict()

    /// The session is gone; nothing can be decided until somebody logs in.
    data object SignedOut : ServerVerdict()

    companion object {
        /// An allowlist, not "any 4xx": hiday is often self-hosted, and a
        /// proxy, WAF or captive portal on the way can answer anything.
        /// Mistaking one of those for a verdict loses somebody's hours;
        /// retrying a real one only drains the queue late.
        val rejectionStatuses = setOf(400, 403, 404, 409, 410, 422)

        fun of(error: Throwable): ServerVerdict = when (error) {
            is ApiError.Unreachable -> Undecided(backOff = false)
            is ApiError.SignedOut -> SignedOut
            is ApiError.Refused ->
                if (error.status in rejectionStatuses) Rejected(error.text) else Undecided(backOff = true)
            // A 2xx: the server did it, we just can't read what it said.
            is ApiError.UnreadableSuccess -> Accepted
            else -> Undecided(backOff = false)
        }
    }
}
