export class HttpError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message)
  }
}
export const notFound = (what: string) => new HttpError(404, 'not_found', `${what} was not found.`)
