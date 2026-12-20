package com.potatomotato.helm.link

import com.potatomotato.helm.wire.MAX_INK_BATCH_POINTS
import com.potatomotato.helm.wire.InkBatch
import com.potatomotato.helm.wire.InkPoint
import java.util.UUID

/** One pointer gesture is one undo unit, even when the transport needs several packets. */
internal class InkGesture {
    private val id = UUID.randomUUID().toString()
    private val points = mutableListOf<InkPoint>()
    private var offset = 0

    fun add(point: InkPoint) {
        if (points.size < 5000) points.add(point)
    }

    fun flush(): InkBatch? {
        if (offset == points.size) return null
        val end = minOf(points.size, offset + MAX_INK_BATCH_POINTS)
        val batch = InkBatch(id, offset, points.subList(offset, end).toList())
        offset = end
        return batch
    }
}
