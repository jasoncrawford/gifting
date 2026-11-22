import './FormError.css'

// A plain error under a form, announced to screen readers when it appears.
export function FormError({ children }: { children: string | null }) {
  return children ? (
    <p className="form-error" role="alert">
      {children}
    </p>
  ) : null
}
