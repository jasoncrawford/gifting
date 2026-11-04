// A page a later task fills in. It exists now so its route is reserved and
// needs sign-in; it knows nothing about the data it will show.
export function Placeholder({ title }: { title: string }) {
  return <h1 className="placeholder-title">{title}</h1>
}
