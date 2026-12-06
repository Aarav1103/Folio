import { useEffect, useState } from 'react'
import { Copy, Check, Share2, Loader2 } from 'lucide-react'
import Modal from './Modal'
import { useLibrary } from '../contexts/LibraryContext'
import {
  createShare, listShares, revokeShare, shareUrl, shareMessage, ShareError,
  EXPIRY_CHOICES, DEFAULT_DAYS,
} from '../lib/shares'

const when = (iso) => new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    return false
  }
}

// Makes, lists and stops the share links of one book. A book from a public catalog needs nothing
// more than a length of time. A book imported from a file hands out a copy of that file, so the
// person must say they have the right to share it, and the links count how many people took it.
export default function ShareDialog({ book, onClose }) {
  const { cloudFiles, isOnline } = useLibrary()
  const isFile = book.source === 'import'
  const tooLarge = isFile && cloudFiles[book.id] === 'too_large'

  const [days, setDays] = useState(DEFAULT_DAYS)
  const [agreed, setAgreed] = useState(false)
  const [links, setLinks] = useState(null) // null while loading
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [copied, setCopied] = useState('') // the token whose link was just copied
  const [fresh, setFresh] = useState('') // the link made a moment ago

  // The links are fetched when the dialog opens and again (reload) after one is made or stopped
  const [reload, setReload] = useState(0)
  useEffect(() => {
    let cancelled = false
    listShares(book.id)
      .then((rows) => { if (!cancelled) setLinks(rows) })
      .catch((err) => {
        console.error('Could not load share links', err)
        if (cancelled) return
        setLinks([])
        setError('Could not load your links. Sharing may not be set up yet.')
      })
    return () => { cancelled = true }
  }, [book.id, reload])

  async function copy(token) {
    const ok = await copyText(shareUrl(token))
    setCopied(ok ? token : '')
    if (!ok) setError('Could not copy. Select the link and copy it by hand.')
    else setTimeout(() => setCopied((now) => (now === token ? '' : now)), 2000)
  }

  async function make() {
    setError('')
    setBusy(true)
    try {
      const token = await createShare(book.id, days)
      setFresh(token)
      setReload((n) => n + 1)
      copy(token)
    } catch (err) {
      setError(err instanceof ShareError ? err.message : shareMessage('failed'))
    } finally {
      setBusy(false)
    }
  }

  async function stop(token) {
    setError('')
    try {
      await revokeShare(token)
      if (fresh === token) setFresh('')
      setReload((n) => n + 1)
    } catch (err) {
      console.error('Could not stop link', err)
      setError('Could not stop that link. Try again.')
    }
  }

  async function sendWithApp(token) {
    try {
      await navigator.share({ title: book.title, text: `${book.title} on Folio`, url: shareUrl(token) })
    } catch { /* closed without sending */ }
  }

  const canMake = !busy && isOnline && !tooLarge && (!isFile || agreed)

  return (
    <Modal title="Share this book" onClose={onClose}>
      <p className="text-sm text-ink font-medium truncate">{book.title}</p>
      {book.author && <p className="text-xs text-ink-muted truncate mb-4">{book.author}</p>}

      {tooLarge ? (
        <p className="text-sm text-ink-muted mb-4">
          This file is over 50 MB, so it is only on this device and cannot be shared by link.
        </p>
      ) : (
        <>
          <p className="text-sm text-ink-muted mb-3">
            {isFile
              ? 'Anyone with the link can download a copy of this file. They get their own copy, so they can read it even after the link stops.'
              : 'Anyone with the link can add this book to their own library.'}
          </p>

          <fieldset className="mb-3">
            <legend className="text-xs text-ink-muted mb-1.5">The link works for</legend>
            <div className="flex gap-1.5">
              {EXPIRY_CHOICES.map((choice) => (
                <button
                  key={choice.days}
                  type="button"
                  aria-pressed={days === choice.days}
                  onClick={() => setDays(choice.days)}
                  className={`flex-1 text-sm py-1.5 rounded-lg border transition-colors ${days === choice.days ? 'border-teal-600 bg-teal-600/10 text-teal-600 font-medium' : 'border-ink/15 text-ink-muted hover:bg-ink/5'}`}
                >
                  {choice.label}
                </button>
              ))}
            </div>
          </fieldset>

          {isFile && (
            <label className="flex items-start gap-2.5 text-sm text-ink mb-4 cursor-pointer">
              <input
                type="checkbox"
                checked={agreed}
                onChange={(e) => setAgreed(e.target.checked)}
                className="mt-0.5 h-4 w-4 accent-teal-600"
              />
              <span>I have the right to share this book.</span>
            </label>
          )}

          <button
            type="button"
            onClick={make}
            disabled={!canMake}
            className="w-full flex items-center justify-center gap-2 text-sm font-medium px-4 py-2.5 rounded-lg bg-teal-600 text-white hover:bg-teal-500 transition-colors disabled:opacity-40"
          >
            {busy && <Loader2 size={15} className="animate-spin" />}
            {busy ? 'Making the link...' : 'Create link'}
          </button>
          {!isOnline && <p className="text-xs text-ink-muted mt-2">You are offline.</p>}
        </>
      )}

      {error && <p role="alert" className="text-sm text-red-600 mt-3">{error}</p>}

      {links === null && <p className="text-xs text-ink-muted mt-4">Loading your links...</p>}
      {links && links.length > 0 && (
        <div className="mt-5">
          <p className="text-xs text-ink-muted mb-2">Your links for this book</p>
          <ul className="space-y-2.5">
            {links.map((link) => (
              <li key={link.token} className={`rounded-lg border px-3 py-2.5 ${fresh === link.token ? 'border-teal-600/60 bg-teal-600/5' : 'border-ink/10'}`}>
                <input
                  readOnly
                  value={shareUrl(link.token)}
                  aria-label="Share link"
                  onFocus={(e) => e.target.select()}
                  className="w-full bg-transparent text-xs text-ink mb-1.5 focus:outline-none"
                />
                <p className="text-xs text-ink-muted mb-2">
                  Works until {when(link.expiresAt)}
                  {link.maxClaims != null && ` · ${link.claims} of ${link.maxClaims} people`}
                </p>
                <div className="flex items-center gap-2">
                  <button type="button" onClick={() => copy(link.token)} className="flex items-center gap-1.5 text-xs font-medium px-2.5 py-1.5 rounded-md bg-ink/5 hover:bg-ink/10 transition-colors">
                    {copied === link.token ? <Check size={13} className="text-teal-600" /> : <Copy size={13} />}
                    {copied === link.token ? 'Copied' : 'Copy'}
                  </button>
                  {typeof navigator.share === 'function' && (
                    <button type="button" onClick={() => sendWithApp(link.token)} className="flex items-center gap-1.5 text-xs font-medium px-2.5 py-1.5 rounded-md bg-ink/5 hover:bg-ink/10 transition-colors">
                      <Share2 size={13} /> Send
                    </button>
                  )}
                  <button type="button" onClick={() => stop(link.token)} className="ml-auto text-xs font-medium px-2.5 py-1.5 rounded-md text-red-600 hover:bg-red-600/10 transition-colors">
                    Stop sharing
                  </button>
                </div>
              </li>
            ))}
          </ul>
          <p className="text-xs text-ink-muted mt-3">Stopping a link does not take back copies people already added.</p>
        </div>
      )}

      <div className="flex justify-end mt-5">
        <button type="button" onClick={onClose} className="text-sm font-medium px-4 py-2 rounded-lg text-ink-muted hover:bg-ink/5 transition-colors">
          Done
        </button>
      </div>
    </Modal>
  )
}
