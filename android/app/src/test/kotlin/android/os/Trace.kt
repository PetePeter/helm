package android.os

/** Compose marks its work for the profiler; the SDK's test jar only throws here. Lets a test run a real composition. */
object Trace {
    @JvmStatic fun beginSection(name: String) = Unit
    @JvmStatic fun endSection() = Unit
}
