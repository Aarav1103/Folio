import { useEffect, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import { BookOpen, Check, Loader2, Plus } from 'lucide-react'
import { useAuth } from '../contexts/AuthContext'
import { useLibrary } from '../contexts/LibraryContext'
import { useImport } from '../contexts/importContext'
import {
  previewShare, fetchSharedFile, bookFromShare, isFileShare, isShareToken,
  rememberShare, forgetShare, shareMessage, ShareError,
} from '../lib/shares'

const day = (iso) => new Date(iso).toLocaleDateString(undefined, { month: 'long', day: 'numeric' })

// The page behind a share link (/s/<token>). Anyone can see the book; adding it needs an account.
// A person who is not signed in is sent to sign in and brought back here (rememberShare).
export default function SharedBook() {
  const { token } = useParams()
  const navigate = useNavigate()
  const { isAuthenticated, loading: authLoading } = useAuth()
  const { ready, isInCollection, addToCollection, isOnline } = useLibrary()
  const { importFiles } = useImport()

  // What the link shows: undefined while loading, null if it does not work. Kept with the token it
  // was loaded for, so a different link never shows the previous book while it loads.
  const [loaded, setLoaded] = useState({ token: null, row: null, failed: false })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const preview = !isShareToken(token) ? null : loaded.token === token ? loaded.row : undefined
  const failed = loaded.token === token && loaded.failed

  useEffect(() => {
    if (!isShareToken(token)) return undefined
    let cancelled = false
    previewShare(token)
      .then((row) => { if (!cancelled) setLoaded({ token, row, failed: false }) })
      .catch((err) => {
        console.error('Could not load the shared book', err)
        if (!cancelled) setLoaded({ token, row: null, failed: true })
      })
    return () => { cancelled = true }
  }, [token])

  // Once signed in, the link has done its job of bringing the person here
  useEffect(() => { if (isAuthenticated) forgetShare() }, [isAuthenticated])

  function signIn(mode) {
    rememberShare(token)
    navigate('/login', { state: { mode } })
  }

  async function add() {
    setError('')
    setBusy(true)
    try {
      if (isFileShare(preview)) {
        const blob = await fetchSharedFile(token)
        const file = new File([blob], `${preview.title || 'book'}.epub`, { type: 'application/epub+zip' })
        importFiles([file]) // the importer shows its own progress and result
        navigate('/collection')
      } else {
        await addToCollection(bookFromShare(preview))
        navigate(`/book/${preview.bookId}`)
      }
    } catch (err) {
      console.error('Could not add the shared book', err)
      setError(err instanceof ShareError ? err.message : shareMessage('failed'))
      setBusy(false)
    }
  }

  const have = !!preview && isAuthenticated && ready && isInCollection(preview.bookId)
  const full = !!preview && preview.isFull && !have

  return (
    <div className="min-h-screen flex items-center justify-center px-6 py-10">
      <div className="w-full max-w-sm text-center">
        <Link to="/" className="inline-flex flex-col items-center mb-8">
          <span className="w-12 h-12 rounded-full bg-teal-100 flex items-center justify-center mb-3">
            <BookOpen size={22} className="text-teal-600" strokeWidth={1.75} />
          </span>
          <span className="font-display text-3xl text-ink">Folio</span>
        </Link>

        {preview === undefined && (
          <p className="flex items-center justify-center gap-2 text-sm text-ink-muted">
            <Loader2 size={15} className="animate-spin" /> Opening the link...
          </p>
        )}

        {preview === null && (
          <div>
            <p className="font-medium text-ink mb-1">{failed ? 'Could not open the link' : 'This link no longer works'}</p>
            <p className="text-sm text-ink-muted mb-5">{failed ? (isOnline ? 'Check your connection and try again.' : shareMessage('offline')) : 'Ask the person who sent it for a new one.'}</p>
            <Link to="/" className="text-teal-600 text-sm font-medium">Go to Folio</Link>
          </div>
        )}

        {preview && (
          <div>
            <p className="text-xs uppercase tracking-wide text-ink-muted mb-4">A book shared with you</p>
            <div className="w-36 mx-auto rounded-sm overflow-hidden shadow-lg mb-5">
              {preview.cover ? (
                <img src={preview.cover} alt={preview.title} className="w-full aspect-[2/3] object-cover" />
              ) : (
                <div className="w-full aspect-[2/3] flex items-center justify-center bg-gradient-to-br from-teal-100 to-parchment p-4">
                  <span className="font-display text-sm text-teal-600 text-center">{preview.title}</span>
                </div>
              )}
            </div>
            <h1 className="font-display text-2xl text-ink leading-tight">{preview.title}</h1>
            {preview.author && <p className="text-ink-muted mt-1">{preview.author}</p>}
            <p className="text-xs text-ink-muted mt-3">The link works until {day(preview.expiresAt)}.</p>

            <div className="mt-6 flex flex-col gap-2.5">
              {authLoading || (isAuthenticated && !ready) ? (
                <p className="text-sm text-ink-muted">Loading your library...</p>
              ) : !isAuthenticated ? (
                <>
                  <button onClick={() => signIn('signin')} className="bg-teal-600 text-white text-sm font-medium py-3 rounded-lg hover:bg-teal-500 transition-colors">
                    Sign in to add this book
                  </button>
                  <button onClick={() => signIn('signup')} className="border border-ink/15 text-sm font-medium py-3 rounded-lg hover:bg-ink/5 transition-colors">
                    Create a free account
                  </button>
                </>
              ) : have ? (
                <>
                  <p className="flex items-center justify-center gap-1.5 text-sm text-teal-600"><Check size={15} /> Already in your library</p>
                  <button onClick={() => navigate(`/book/${preview.bookId}`)} className="bg-teal-600 text-white text-sm font-medium py-3 rounded-lg hover:bg-teal-500 transition-colors">
                    Open the book
                  </button>
                </>
              ) : full ? (
                <p className="text-sm text-ink-muted">{shareMessage('full')}</p>
              ) : (
                <button
                  onClick={add}
                  disabled={busy || !isOnline}
                  className="flex items-center justify-center gap-2 bg-teal-600 text-white text-sm font-medium py-3 rounded-lg hover:bg-teal-500 transition-colors disabled:opacity-50"
                >
                  {busy ? <Loader2 size={16} className="animate-spin" /> : <Plus size={16} />}
                  {busy ? 'Adding...' : 'Add to my library'}
                </button>
              )}
              {error && <p role="alert" className="text-sm text-red-600">{error}</p>}
              {!isOnline && <p className="text-xs text-ink-muted">You are offline.</p>}
            </div>

            {isFileShare(preview) && !have && (
              <p className="text-xs text-ink-muted mt-6">
                This is a book file that another reader shared. You get your own copy. Keep it only if you have the right to read it.
              </p>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
