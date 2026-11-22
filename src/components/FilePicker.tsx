import type { ChangeEvent } from 'react'
import './FilePicker.css'

// A file chooser with a 44px button for a label. The native input stays in the page, hidden but
// focusable, so the keyboard and screen readers use it as usual; the chosen name sits below.
export function FilePicker({
  label,
  accept,
  file,
  onChange,
}: {
  label: string
  accept: string
  file: File | null
  onChange: (file: File | null) => void
}) {
  return (
    <div className="file-picker">
      <label className="file-picker-button">
        <span>{label}</span>
        <input type="file" className="visually-hidden" accept={accept} onChange={(e: ChangeEvent<HTMLInputElement>) => onChange(e.target.files?.[0] ?? null)} />
      </label>
      {file && <span className="file-picker-name">{file.name}</span>}
    </div>
  )
}
