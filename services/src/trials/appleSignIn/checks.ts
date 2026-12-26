/**
 * Everything the trial uses of the checks behind Sign in with Apple, which are written and tested on their own in
 * src/shared/appleSignIn. In one place, so that a test can put stand-ins here.
 */

export { checkAppleAnswer } from "../../shared/appleSignIn/appleAnswer";
export { APPLE_KEYS_URL, AppleKeyCache } from "../../shared/appleSignIn/appleKeys";
export { APPLE_ISSUER, readSignedClaims, verifyIdentityToken } from "../../shared/appleSignIn/identityToken";
export { OneTimeCodes, nonceFor } from "../../shared/appleSignIn/oneTimeCodes";
export {
  answerFor,
  appleIdKeyFor,
  checkSignInTicket,
  checkSignUpTicket,
  emailHolder,
  emailSpellings,
} from "../../shared/appleSignIn/tickets";
