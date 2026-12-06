// Sharing a book with other people through a link (see supabase-sharing.sql and
// supabase/functions/book-share-file).
//
// The owner makes a link in the Share dialog. The link opens /s/<token>, which shows the book to
// anyone and lets a signed-in person add it to their library: a book from a public catalog is
// added as it is, an imported book's file is downloaded through a short-lived address from the
// Edge Function and imported like any file, so the person ends up with their own copy.

import { supabase } from './supabase'

export const EXPIRY_CHOICES = [
  { days: 1, label: '1 day' },
  { days: 7, label: '7 days' },
  { days: 30, label: '30 days' },
]
export const DEFAULT_DAYS = 7
export const MAX_LIVE_LINKS = 20

const TOKEN = /^[0-9a-f]{32}$/
export const isShareToken = (value) => typeof value === 'string' && TOKEN.test(value)
export const shareUrl = (token, origin = window.location.origin) => `${origin}/s/${token}`

// A problem the person can act on. `code` is one of: not_in_library, no_file, too_many_links,
// bad_expiry, gone, full, sign_in, offline, bad_file, failed.
export class ShareError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

const MESSAGES = {
  not_in_library: 'This book is not in your library.',
  no_file: 'This book\'s file is not in your account yet, so it cannot be shared. If it is over 50 MB it stays on this device only.',
  too_many_links: `You already have ${MAX_LIVE_LINKS} links. Stop one to make another.`,
  bad_expiry: 'Choose how long the link should work.',
  gone: 'This link no longer works. Ask the person who sent it for a new one.',
  full: 'This link has reached the number of people it allows. Ask the person who sent it for a new one.',
  sign_in: 'Sign in to add this book.',
  offline: 'You are offline. Try again when you are back online.',
  bad_file: 'The file could not be read. Ask the person who sent it to share it again.',
  failed: 'Something went wrong. Try again.',
}
export const shareMessage = (code) => MESSAGES[code] || MESSAGES.failed

// The database raises its refusals as short words (create_book_share).
function codeFromDatabase(error) {
  const text = String((error && error.message) || '')
  for (const code of ['not_in_library', 'no_file', 'too_many_links', 'bad_expiry']) {
    if (text.includes(code)) return code
  }
  return 'failed'
}

// Makes a link for a book in the library and returns its token.
export async function createShare(bookId, days) {
  if (!navigator.onLine) throw new ShareError('offline', MESSAGES.offline)
  const { data, error } = await supabase.rpc('create_book_share', { p_book_id: bookId, p_days: days })
  if (error) {
    const code = codeFromDatabase(error)
    throw new ShareError(code, shareMessage(code))
  }
  return data
}

// The owner's live links for one book, newest first.
export async function listShares(bookId) {
  const { data, error } = await supabase
    .from('book_shares')
    .select('token, expires_at, claims, max_claims, created_at')
    .eq('book_id', bookId)
    .is('revoked_at', null)
    .gt('expires_at', new Date().toISOString())
    .order('created_at', { ascending: false })
  if (error) throw error
  return (data || []).map((row) => ({
    token: row.token,
    expiresAt: row.expires_at,
    claims: row.claims,
    maxClaims: row.max_claims,
    createdAt: row.created_at,
  }))
}

export async function revokeShare(token) {
  const { error } = await supabase.rpc('revoke_book_share', { p_token: token })
  if (error) throw error
}

// What a link shows, or null if it does not work (unknown, stopped or past its date: the same
// answer for all three).
export async function previewShare(token) {
  if (!isShareToken(token)) return null
  const { data, error } = await supabase.rpc('preview_book_share', { p_token: token })
  if (error) throw error
  const row = Array.isArray(data) ? data[0] : data
  if (!row) return null
  return {
    bookId: row.book_id,
    title: row.title,
    author: row.author,
    cover: row.cover,
    source: row.source,
    sourceId: row.source_id,
    epubUrl: row.epub_url,
    textUrl: row.text_url,
    expiresAt: row.expires_at,
    isFull: !!row.is_full,
  }
}

// An imported book is a file; anything else is a book from a public catalog that can be fetched
// again from its source, so there is no file to hand out.
export const isFileShare = (preview) => !!preview && preview.source === 'import'

// A catalog book as the library keeps it (the same fields another device gets from the account).
export function bookFromShare(preview) {
  return {
    id: preview.bookId,
    title: preview.title,
    author: preview.author,
    cover: preview.cover,
    source: preview.source,
    sourceId: preview.sourceId,
    epubUrl: preview.epubUrl,
    textUrl: preview.textUrl,
    addedAt: Date.now(),
  }
}

// Downloads the file behind a link as a Blob: asks the Edge Function for a signed address (this
// also counts the person against the link's limit), then fetches it.
export async function fetchSharedFile(token) {
  if (!navigator.onLine) throw new ShareError('offline', MESSAGES.offline)
  const { data, error } = await supabase.functions.invoke('book-share-file', { body: { token } })
  if (error) {
    let code = 'failed'
    try {
      const body = await error.context.json()
      if (body && ['gone', 'full', 'sign_in'].includes(body.error)) code = body.error
    } catch { /* no readable answer: the request itself failed */ }
    throw new ShareError(code, shareMessage(code))
  }
  if (!data || !data.url) throw new ShareError('gone', MESSAGES.gone)
  let response
  try {
    response = await fetch(data.url)
  } catch {
    throw new ShareError('failed', MESSAGES.failed)
  }
  if (!response.ok) throw new ShareError('gone', MESSAGES.gone)
  const blob = await response.blob()
  if (blob.size === 0) throw new ShareError('bad_file', MESSAGES.bad_file)
  return blob
}

// A person who opens a link before signing in is sent back to it after they do (also after the
// email confirmation, which can open in another tab, so it is kept in localStorage) for a while.
const PENDING_KEY = 'folio-pending-share'
const PENDING_MS = 60 * 60 * 1000

export function rememberShare(token, now = Date.now()) {
  try { localStorage.setItem(PENDING_KEY, JSON.stringify({ token, at: now })) } catch { /* storage unavailable */ }
}
export function pendingShare(now = Date.now()) {
  try {
    const saved = JSON.parse(localStorage.getItem(PENDING_KEY) || 'null')
    if (saved && isShareToken(saved.token) && now - saved.at < PENDING_MS) return saved.token
  } catch { /* unreadable: treat as none */ }
  return null
}
export function forgetShare() {
  try { localStorage.removeItem(PENDING_KEY) } catch { /* storage unavailable */ }
}
