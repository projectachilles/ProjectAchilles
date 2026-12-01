import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';

const seen = vi.hoisted(() => ({} as Record<string, Record<string, unknown>>));
vi.mock('@clerk/clerk-react', () => {
  const record = (name: string) => (props: Record<string, unknown> & { children?: ReactNode }) => {
    seen[name] = props;
    return <div data-testid={name}>{props.children}</div>;
  };
  return {
    ClerkProvider: record('ClerkProvider'),
    SignedIn: record('SignedIn'),
    SignedOut: record('SignedOut'),
    RedirectToSignIn: record('RedirectToSignIn'),
    SignIn: record('SignIn'),
    SignUp: record('SignUp'),
    UserProfile: record('UserProfile'),
  };
});

import { AuthProvider, SignedInOnly, SignInScreen, SignUpScreen, ProfileScreen } from '@/lib/auth';

beforeEach(() => { for (const k of Object.keys(seen)) delete seen[k]; });

describe('auth seam components over Clerk', () => {
  it('AuthProvider gives ClerkProvider a key and the sign-out URL, and renders its children', () => {
    render(<AuthProvider><span>child</span></AuthProvider>);
    expect(seen.ClerkProvider.afterSignOutUrl).toBe('/');
    expect('publishableKey' in seen.ClerkProvider).toBe(true);
    expect(screen.getByTestId('ClerkProvider')).toContainElement(screen.getByText('child'));
  });
  it('SignedInOnly shows children when signed in and redirects to sign-in when signed out', () => {
    render(<SignedInOnly><span>secret</span></SignedInOnly>);
    expect(screen.getByTestId('SignedIn')).toContainElement(screen.getByText('secret'));
    expect(screen.getByTestId('SignedOut')).toContainElement(screen.getByTestId('RedirectToSignIn'));
    expect(screen.getByTestId('SignedIn')).not.toContainElement(screen.getByTestId('RedirectToSignIn'));
  });
  it('SignInScreen routes by path to the sign-up page and on to the dashboard', () => {
    render(<SignInScreen />);
    expect(seen.SignIn).toMatchObject({
      routing: 'path', path: '/sign-in', signUpUrl: '/sign-up', afterSignInUrl: '/dashboard',
    });
  });
  it('SignUpScreen routes by path to the sign-in page and on to the dashboard', () => {
    render(<SignUpScreen />);
    expect(seen.SignUp).toMatchObject({
      routing: 'path', path: '/sign-up', signInUrl: '/sign-in', afterSignUpUrl: '/dashboard',
    });
  });
  it('ProfileScreen renders the Clerk user profile', () => {
    render(<ProfileScreen />);
    expect(screen.getByTestId('UserProfile')).toBeInTheDocument();
  });
});
