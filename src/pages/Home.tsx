import { PhotoOffer } from '../components/PhotoOffer'
import { photoOfferPending } from '../lib/photoOffer'
import { useSession } from '../lib/session'
import { Placeholder } from './Placeholder'

// Task 12 builds the real home. A new signup is offered a photo here, once.
export function Home() {
  const { person } = useSession()
  const offerPhoto = person && !person.photoUrl && !person.photoPromptedAt && photoOfferPending(person.email)
  return (
    <>
      <Placeholder title="Coming up" />
      {offerPhoto && <PhotoOffer />}
    </>
  )
}
