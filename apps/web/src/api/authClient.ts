import { AuthState, DaemonRoutes, LoginRequest, LoginResponse, PasswordChangeRequest, PasswordConfirmRequest, SignoutRequest } from '@ai-assistant/shared'
import { ApiError, apiCall } from './http'
import { currentPairingProof, storePairingProof } from './terminalClient'

/**
 * Sign-in from the browser: the login screen (password, Windows Hello), and Settings (set or change the password, add or
 * remove passkeys, sign out, unlock terminals). WebAuthn runs through @simplewebauthn/browser, loaded only when needed.
 */

export async function getAuthState(): Promise<AuthState> {
  const data = await apiCall('GET', DaemonRoutes.authState, undefined, 5000)
  const parsed = AuthState.safeParse(data)
  if (!parsed.success) throw new ApiError(0, 'protocol', 'The daemon sent a sign-in state this app does not understand. Rebuild the web app.')
  return parsed.data
}

function adopt(data: unknown): void {
  const parsed = LoginResponse.safeParse(data)
  if (!parsed.success) throw new ApiError(0, 'protocol', 'The daemon answered the sign-in in a way this app does not understand.')
  if (parsed.data.terminalProof) storePairingProof(parsed.data.terminalProof)
}

export async function loginWithPassword(password: string): Promise<void> {
  adopt(await apiCall('POST', DaemonRoutes.authLogin, LoginRequest.parse({ password })))
}

/** Is the page on the one origin where passkeys work (http://localhost:PORT)? */
export function onPasskeyOrigin(state: Pick<AuthState, 'passkeyOrigin'>): boolean {
  return typeof location !== 'undefined' && location.origin.toLowerCase() === state.passkeyOrigin.toLowerCase()
}

export async function loginWithPasskey(): Promise<void> {
  const { startAuthentication } = await import('@simplewebauthn/browser')
  const { challengeId, options } = (await apiCall('POST', DaemonRoutes.passkeyLoginOptions, {})) as { challengeId: string; options: Parameters<typeof startAuthentication>[0]['optionsJSON'] }
  let response: unknown
  try {
    response = await startAuthentication({ optionsJSON: options })
  } catch (err) {
    throw new ApiError(0, 'passkey_cancelled', err instanceof Error && err.name === 'NotAllowedError' ? 'Windows Hello was cancelled.' : 'Windows Hello did not finish.')
  }
  adopt(await apiCall('POST', DaemonRoutes.passkeyLoginVerify, { challengeId, response }))
}

/** Adding a passkey needs the password: a session cookie alone is not enough. */
export async function registerPasskey(label: string, password: string): Promise<void> {
  const { startRegistration } = await import('@simplewebauthn/browser')
  const { challengeId, options } = (await apiCall('POST', DaemonRoutes.passkeyRegisterOptions, PasswordConfirmRequest.parse({ password }))) as { challengeId: string; options: Parameters<typeof startRegistration>[0]['optionsJSON'] }
  let response: unknown
  try {
    response = await startRegistration({ optionsJSON: options })
  } catch (err) {
    throw new ApiError(0, 'passkey_cancelled', err instanceof Error && err.name === 'NotAllowedError' ? 'Windows Hello was cancelled.' : 'The passkey could not be created.')
  }
  await apiCall('POST', DaemonRoutes.passkeyRegisterVerify, { challengeId, response, ...(label.trim() ? { label: label.trim().slice(0, 60) } : {}) })
}

export async function deletePasskey(id: string, password: string): Promise<void> {
  await apiCall('DELETE', DaemonRoutes.passkey(id), PasswordConfirmRequest.parse({ password }))
}

/** Setting the FIRST password needs the pairing proof the console link gave this browser; changing it needs the current one. */
export async function setPassword(next: string, current?: string): Promise<void> {
  const proof = currentPairingProof()
  await apiCall('PUT', DaemonRoutes.authPassword, PasswordChangeRequest.parse({ next, ...(current ? { current } : {}) }), 20_000, proof ? { 'X-Terminal-Proof': proof } : {})
}

export async function unlockTerminals(password: string): Promise<void> {
  adopt(await apiCall('POST', DaemonRoutes.authTerminalProof, PasswordConfirmRequest.parse({ password })))
}

export async function signOut(everywhere = false): Promise<void> {
  await apiCall('POST', DaemonRoutes.authSignout, SignoutRequest.parse(everywhere ? { everywhere: true } : {}))
}
