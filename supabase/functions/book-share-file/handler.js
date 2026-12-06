// Hands out a short-lived download address for a book shared through a link.
//
// The book files live in a private bucket that only their owner can read. A person holding a share
// link is not the owner, so the app asks this function instead: it checks who is asking, asks the
// database whether the link may still be used (claim_book_share, which also counts the person
// against the link's limit), and only then signs an address for the file that works for two minutes.
// The place of the file always comes from the database, never from the request.
//
// This file takes the Supabase client as a parameter so it can be tested without Deno.

export const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}

export const SIGNED_URL_SECONDS = 120
const TOKEN = /^[0-9a-f]{32}$/

function reply(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } })
}

export async function handle(req, admin) {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS })
  if (req.method !== 'POST') return reply(405, { error: 'method' })

  let body
  try { body = await req.json() } catch { return reply(400, { error: 'bad_request' }) }
  const token = body && body.token
  // A token that cannot exist is answered like one that does not
  if (typeof token !== 'string' || !TOKEN.test(token)) return reply(404, { error: 'gone' })

  // Only a signed-in person may take a copy (the public key alone is not a person)
  const jwt = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '')
  if (!jwt) return reply(401, { error: 'sign_in' })
  const { data: who, error: whoError } = await admin.auth.getUser(jwt)
  if (whoError || !who || !who.user) return reply(401, { error: 'sign_in' })

  const { data: claim, error: claimError } = await admin.rpc('claim_book_share', { p_token: token, p_user: who.user.id })
  if (claimError) return reply(500, { error: 'server' })
  if (!claim || !claim.ok) return reply(claim && claim.reason === 'full' ? 409 : 404, { error: (claim && claim.reason) || 'gone' })

  const { data: signed, error: signError } = await admin.storage.from('books').createSignedUrl(claim.path, SIGNED_URL_SECONDS)
  if (signError || !signed || !signed.signedUrl) return reply(404, { error: 'gone' })
  return reply(200, { url: signed.signedUrl })
}
