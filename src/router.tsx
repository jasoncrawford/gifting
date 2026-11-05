import { createBrowserRouter } from 'react-router-dom'
import { Layout } from './components/Layout'
import { NotFound } from './components/NotFound'
import { RequireSession } from './components/RequireSession'
import { CreateEvent } from './pages/CreateEvent'
import { Event } from './pages/Event'
import { EmailLink } from './pages/EmailLink'
import { Home } from './pages/Home'
import { Idea } from './pages/Idea'
import { PastEvents } from './pages/PastEvents'
import { Placeholder } from './pages/Placeholder'
import { SignIn } from './pages/SignIn'
import { Signup } from './pages/Signup'
import { Unsubscribe } from './pages/Unsubscribe'

// Routes later tasks fill in are reserved here as placeholders. Anything not
// listed is NotFound.
export const router = createBrowserRouter([
  {
    element: <Layout />,
    children: [
      { path: '/sign-in', element: <SignIn /> },
      { path: '/signup', element: <Signup /> },
      { path: '/l/:token', element: <EmailLink /> },
      { path: '/unsubscribe', element: <Unsubscribe /> },
      {
        element: <RequireSession />,
        children: [
          { path: '/', element: <Home /> },
          { path: '/past', element: <PastEvents /> },
          { path: '/events/new', element: <CreateEvent /> },
          { path: '/events/:id', element: <Event /> },
          { path: '/events/:eventId/o/:occurrenceId', element: <Event /> },
          { path: '/ideas/:id', element: <Idea /> },
          { path: '/settings', element: <Placeholder title="Settings" /> },
        ],
      },
      { path: '*', element: <NotFound /> },
    ],
  },
])
