// Errors whose text is written for the client. Anything else is logged and replaced with a generic message.
// Shared by the server and the AI modules so they all mark errors the same way.
export const userError = msg => Object.assign(new Error(msg), { friendly: true });
// Our side failed (not the client's files): the job's daily try is given back.
export const serviceError = msg => Object.assign(userError(msg), { serviceFault: true });