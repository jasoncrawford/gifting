import { Paper, type PaperPattern } from './Paper'
import './PaperBand.css'

// A modest strip of wrapping paper at the top of a page that has no banner of its own. Decoration only.
export function PaperBand({ pattern }: { pattern: PaperPattern }) {
  return <Paper pattern={pattern} className="paper-band" />
}
