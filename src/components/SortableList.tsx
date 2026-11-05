import {
  DndContext,
  KeyboardSensor,
  PointerSensor,
  TouchSensor,
  closestCenter,
  useSensor,
  useSensors,
  type Announcements,
  type DragEndEvent,
} from '@dnd-kit/core'
import { SortableContext, arrayMove, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import type { ReactNode } from 'react'
import { useDragging } from '../lib/dragging'
import type { MoveTo } from '../lib/ideaActions'
import './SortableList.css'

export type SortableItem = { id: string; title: string; sunk: boolean }

type Props<T extends SortableItem> = {
  items: T[]
  label: string
  // True for a past occasion: rows are plain, with nothing to drag.
  readOnly: boolean
  // `order` is the new order of the rows that can move.
  onMove: (id: string, to: MoveTo, order: string[]) => void
  // `handle` is the grip, or null when this row can't be moved.
  renderRow: (item: T, handle: ReactNode) => ReactNode
}

const INSTRUCTIONS =
  'To pick up this idea, press space. Use the arrow keys to move it, then press space to drop it, or escape to cancel.'

function Row({ item, children }: { item: SortableItem; children: (handle: ReactNode) => ReactNode }) {
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({ id: item.id })
  const handle = (
    <button
      type="button"
      ref={setActivatorNodeRef}
      className="grip"
      aria-label={`Reorder ${item.title}`}
      {...attributes}
      {...listeners}
    >
      <svg aria-hidden="true" width="12" height="18" viewBox="0 0 12 18" fill="currentColor">
        <circle cx="3" cy="3" r="1.6" />
        <circle cx="9" cy="3" r="1.6" />
        <circle cx="3" cy="9" r="1.6" />
        <circle cx="9" cy="9" r="1.6" />
        <circle cx="3" cy="15" r="1.6" />
        <circle cx="9" cy="15" r="1.6" />
      </svg>
    </button>
  )
  return (
    <li
      ref={setNodeRef}
      className={isDragging ? 'sortable-row sortable-row-lifted' : 'sortable-row'}
      style={{ transform: CSS.Transform.toString(transform), transition }}
    >
      {children(handle)}
    </li>
  )
}

// A list of ideas that can be reordered by dragging or with the keyboard. Rows that are sunk (a no,
// or a change of mind) stay at the bottom and don't move. While a drag is on, the page is told so
// it can hold other updates back.
export function SortableList<T extends SortableItem>({ items, label, readOnly, onMove, renderRow }: Props<T>) {
  const { setDragging } = useDragging()
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 150, tolerance: 8 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  )
  const movable = items.filter((i) => !i.sunk)
  const sunk = items.filter((i) => i.sunk)

  if (readOnly) {
    return (
      <ul className="sortable" aria-label={label}>
        {items.map((item) => (
          <li key={item.id} className="sortable-row">
            {renderRow(item, null)}
          </li>
        ))}
      </ul>
    )
  }

  const titleOf = (id: string | number) => items.find((i) => i.id === id)?.title ?? 'idea'
  const place = (id: string | number) => `position ${movable.findIndex((i) => i.id === id) + 1} of ${movable.length}`
  const announcements: Announcements = {
    onDragStart: ({ active }) => `Picked up ${titleOf(active.id)}. It is in ${place(active.id)}.`,
    onDragOver: ({ active, over }) => (over ? `${titleOf(active.id)} is over ${titleOf(over.id)}, ${place(over.id)}.` : undefined),
    onDragEnd: ({ active, over }) => `${titleOf(active.id)} was dropped${over ? ` in ${place(over.id)}` : ''}.`,
    onDragCancel: ({ active }) => `Moving ${titleOf(active.id)} was cancelled. It is back where it was.`,
  }

  function end({ active, over }: DragEndEvent) {
    const from = movable.findIndex((i) => i.id === active.id)
    const to = over ? movable.findIndex((i) => i.id === over.id) : -1
    if (from >= 0 && to >= 0 && from !== to) {
      const order = arrayMove(movable, from, to).map((i) => i.id)
      // The row above it, or when it lands first, the row below.
      onMove(String(active.id), to > 0 ? { afterId: order[to - 1] } : { beforeId: order[1] }, order)
    }
    setDragging(false)
  }

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCenter}
      accessibility={{ announcements, screenReaderInstructions: { draggable: INSTRUCTIONS } }}
      onDragStart={() => setDragging(true)}
      onDragEnd={end}
      onDragCancel={() => setDragging(false)}
    >
      <ul className="sortable" aria-label={label}>
        <SortableContext items={movable.map((i) => i.id)} strategy={verticalListSortingStrategy}>
          {movable.map((item) => (
            <Row key={item.id} item={item}>
              {(handle) => renderRow(item, handle)}
            </Row>
          ))}
        </SortableContext>
        {sunk.map((item) => (
          <li key={item.id} className="sortable-row">
            {renderRow(item, null)}
          </li>
        ))}
      </ul>
    </DndContext>
  )
}
