package android.util

/** The Compose runtime keeps changed composition locals in one; the stub android.jar throws for every call. */
class SparseArray<E>(@Suppress("UNUSED_PARAMETER") initialCapacity: Int = 10) {
    private val entries = HashMap<Int, E>()

    fun get(key: Int): E? = entries[key]
    fun get(key: Int, default: E): E = entries[key] ?: default
    fun put(key: Int, value: E) { entries[key] = value }
    fun remove(key: Int) { entries.remove(key) }
    fun indexOfKey(key: Int): Int = entries.keys.sorted().indexOf(key)
    fun clear() = entries.clear()
    fun size(): Int = entries.size
}
