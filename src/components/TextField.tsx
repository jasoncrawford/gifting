import { forwardRef, useId, type InputHTMLAttributes } from 'react'
import './TextField.css'

type Props = InputHTMLAttributes<HTMLInputElement> & { label: string; error?: string | null }

export const TextField = forwardRef<HTMLInputElement, Props>(function TextField({ label, error, ...rest }, ref) {
  const id = useId()
  const errorId = `${id}-error`
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <input
        {...rest}
        ref={ref}
        id={id}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? errorId : undefined}
      />
      {error && (
        <p id={errorId} className="field-error" role="alert">
          {error}
        </p>
      )}
    </div>
  )
})
