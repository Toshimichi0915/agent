export class ApiError extends Error {
  readonly status: number
  readonly code: string
  readonly details?: unknown

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message)
    this.status = status
    this.code = code
    this.details = details
  }
}

export const invalid = (message: string) => new ApiError(400, "invalid", message)
export const unauthorized = (message = "Sign in to continue.") => new ApiError(401, "unauthorized", message)
export const forbidden = (message = "You don't have permission to do that.") => new ApiError(403, "forbidden", message)
export const notFound = (what = "That") => new ApiError(404, "not_found", `${what} was not found.`)
export const conflict = (message: string, details?: unknown) => new ApiError(409, "conflict", message, details)
