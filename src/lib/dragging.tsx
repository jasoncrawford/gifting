import { createContext, useContext } from 'react'

// Whether someone is dragging an idea on the page. Anything that would change the lists under a
// drag (a refetch, a live update) waits until it ends.
export type Dragging = { isDragging: boolean; setDragging: (value: boolean) => void }

export const DraggingContext = createContext<Dragging>({ isDragging: false, setDragging: () => {} })

export const useDragging = (): Dragging => useContext(DraggingContext)
