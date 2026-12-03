// Errors with a stable `code`, reported in --json output so scripts (and
// bugbear) can tell failures apart without matching message text.
export function wrnError(code, message) {
  const err = new Error(message)
  err.code = code
  return err
}
