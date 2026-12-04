import { createContext, useContext, useEffect, useState } from 'react'
import { supabase } from '../lib/supabase'

const AuthContext = createContext(null)

// Where a link in a confirmation email (or the return from Google) sends the
// person: this same site, wherever it is being used from. Without it Supabase
// uses the "Site URL" saved in the project's auth settings, which starts out as
// http://localhost:3000. The address must also be listed under "Redirect URLs"
// there, or Supabase ignores it and falls back to that Site URL.
function returnUrl() {
  return `${window.location.origin}/`
}

// When a link in an email is expired or was already used, Supabase sends the
// person back with the reason in the address (#error_description=...) and no
// session. Read it once, before anything tidies the address, so it can be shown.
function readLinkError() {
  const params = new URLSearchParams(window.location.hash.replace(/^#/, ''))
  const query = new URLSearchParams(window.location.search)
  const text = params.get('error_description') || query.get('error_description')
  return text ? text.replace(/\+/g, ' ') : ''
}

export function AuthProvider({ children }) {
  const [user, setUser] = useState(null)
  const [loading, setLoading] = useState(true)
  const [linkError] = useState(readLinkError)

  useEffect(() => {
    supabase.auth.getSession().then(({ data }) => {
      setUser(data?.session?.user || null)
      setLoading(false)
    })

    const { data: listener } = supabase.auth.onAuthStateChange((_event, session) => {
      setUser(session?.user || null)
    })

    return () => listener.subscription.unsubscribe()
  }, [])

  async function signInWithEmail(email, password) {
    const { error } = await supabase.auth.signInWithPassword({ email, password })
    if (error) throw error
  }

  async function signUpWithEmail(email, password) {
    const { error } = await supabase.auth.signUp({ email, password, options: { emailRedirectTo: returnUrl() } })
    if (error) throw error
  }

  async function signInWithGoogle() {
    const { error } = await supabase.auth.signInWithOAuth({ provider: 'google', options: { redirectTo: returnUrl() } })
    if (error) throw error
  }

  async function signOut() {
    await supabase.auth.signOut()
  }

  const value = {
    user,
    loading,
    linkError,
    isAuthenticated: !!user,
    signInWithEmail,
    signUpWithEmail,
    signInWithGoogle,
    signOut,
  }

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}

export function useAuth() {
  const ctx = useContext(AuthContext)
  if (!ctx) throw new Error('useAuth must be used within AuthProvider')
  return ctx
}
