export { auth as middleware } from './auth';

export const config = {
  // everything except the auth endpoints themselves and static assets
  // sits behind sign-in: the overview alone names every enrolled mailbox.
  matcher: ['/((?!api/auth|_next/static|_next/image|favicon.ico).*)'],
};
