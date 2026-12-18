/** The resource does not exist, or the user has no access to it (the two are not told apart). */
export class NotFoundError extends Error {
  constructor(what = "Not found") {
    super(what);
    this.name = "NotFoundError";
  }
}

/** The request conflicts with the resource's state. */
export class ConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConflictError";
  }
}

/** The user can see the resource but their role does not allow this. */
export class ForbiddenError extends Error {
  constructor(message = "Your role does not allow this.") {
    super(message);
    this.name = "ForbiddenError";
  }
}

/** Errors whose message is safe to show the user. */
export const isUserError = (e: unknown): e is Error =>
  e instanceof NotFoundError || e instanceof ConflictError || e instanceof ForbiddenError;
