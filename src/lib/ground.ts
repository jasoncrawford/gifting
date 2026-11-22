import { useEffect } from 'react'

// Gives the whole page, header included, a colored ground while the page is shown.
export function useGround(ground: 'pine'): void {
  useEffect(() => {
    document.body.dataset.ground = ground
    return () => {
      delete document.body.dataset.ground
    }
  }, [ground])
}
