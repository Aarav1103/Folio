import { createClient } from 'npm:@supabase/supabase-js@2'
import { handle } from './handler.js'

// Uses the project's service role key, which Supabase provides to every Edge Function. It never
// leaves this function: the app only ever receives a signed address that works for two minutes.
const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
  auth: { persistSession: false, autoRefreshToken: false },
})

Deno.serve((req: Request) => handle(req, admin))
