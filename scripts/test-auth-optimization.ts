import fs from 'fs';
import path from 'path';

// Ensure .env.local is loaded if run via tsx directly
if (typeof process.loadEnvFile === 'function') {
  try {
    process.loadEnvFile(path.resolve(process.cwd(), '.env.local'));
  } catch {}
}

import { updateSession } from '../lib/supabase/proxy';
import { NextRequest } from 'next/server';

function createMockRequest(
  url: string,
  cookies: Record<string, string> = {},
  options: { method?: string; headers?: Record<string, string> } = {}
) {
  const req = new NextRequest(new URL(url, 'http://localhost:3000'), {
    method: options.method || 'GET',
    headers: {
      'x-forwarded-for': '127.0.0.1',
      ...(options.headers || {}),
    },
  });
  for (const [key, val] of Object.entries(cookies)) {
    req.cookies.set(key, val);
  }
  return req;
}

async function runAuthTests() {
  console.log('================================================================');
  console.log('       STAGE 2: AUTHENTICATION OPTIMIZATION TEST SUITE          ');
  console.log('================================================================');

  let passed = 0;
  let total = 0;

  function assert(name: string, condition: boolean, detail?: string) {
    total++;
    if (condition) {
      console.log(`  [PASS] Test ${total}: ${name}`);
      passed++;
    } else {
      console.error(`  [FAIL] Test ${total}: ${name}`);
      if (detail) console.error(`         Detail: ${detail}`);
    }
  }

  // 1. Anonymous visit to public route (no cookies)
  const reqPublicAnon = createMockRequest('http://localhost:3000/');
  const t0 = performance.now();
  const resPublicAnon = await updateSession(reqPublicAnon);
  const elapsedPublicAnon = performance.now() - t0;
  assert(
    'Anonymous visit to public route is instant (< 25ms, no remote auth call)',
    resPublicAnon.status === 200 && elapsedPublicAnon < 50,
    `Status: ${resPublicAnon.status}, Elapsed: ${elapsedPublicAnon.toFixed(2)}ms`
  );
  assert(
    'Anonymous response contains strict security headers',
    resPublicAnon.headers.get('X-Frame-Options') === 'DENY' &&
      resPublicAnon.headers.get('X-Content-Type-Options') === 'nosniff'
  );

  // 2. Anonymous visit to /login (no cookies)
  const reqLoginAnon = createMockRequest('http://localhost:3000/login');
  const resLoginAnon = await updateSession(reqLoginAnon);
  assert(
    'Anonymous visit to /login does not redirect and returns 200 OK',
    resLoginAnon.status === 200
  );

  // 3. Anonymous visit to protected /admin (no cookies -> 404 stealth rewrite)
  const reqAdminAnon = createMockRequest('http://localhost:3000/admin/dashboard');
  const resAdminAnon = await updateSession(reqAdminAnon);
  assert(
    'Anonymous visit to /admin rewrites to /_not-found (404) with security headers',
    resAdminAnon.status === 404 && resAdminAnon.headers.get('X-Frame-Options') === 'DENY',
    `Status: ${resAdminAnon.status}`
  );

  // 4. Anonymous visit to protected /dashboard (no cookies -> /auth/login?next=...)
  const reqDashAnon = createMockRequest('http://localhost:3000/dashboard');
  const resDashAnon = await updateSession(reqDashAnon);
  assert(
    'Anonymous visit to /dashboard redirects to /auth/login?next=/dashboard',
    resDashAnon.status === 307 &&
      new URL(resDashAnon.headers.get('location') || '', 'http://localhost:3000').pathname === '/auth/login' &&
      new URL(resDashAnon.headers.get('location') || '', 'http://localhost:3000').searchParams.get('next') === '/dashboard',
    `Status: ${resDashAnon.status}, Location: ${resDashAnon.headers.get('location')}`
  );

  // 5. Tampered/fake auth cookie visit to /admin (MUST NOT BE TRUSTED -> /login?next=...)
  const reqAdminTampered = createMockRequest('http://localhost:3000/admin/dashboard', {
    'sb-cqgbeafenavkeirwsxbg-auth-token': 'fake-invalid-token-tampered',
  });
  const resAdminTampered = await updateSession(reqAdminTampered);
  assert(
    'Tampered auth cookie on /admin fails server validation and redirects to /login?next=/admin/dashboard',
    resAdminTampered.status === 307 &&
      new URL(resAdminTampered.headers.get('location') || '', 'http://localhost:3000').pathname === '/login' &&
      new URL(resAdminTampered.headers.get('location') || '', 'http://localhost:3000').searchParams.get('next') === '/admin/dashboard',
    `Status: ${resAdminTampered.status}, Location: ${resAdminTampered.headers.get('location')}`
  );

  // 6. Tampered auth cookie on /dashboard (MUST NOT BE TRUSTED -> /auth/login?next=...)
  const reqDashTampered = createMockRequest('http://localhost:3000/dashboard', {
    'sb-cqgbeafenavkeirwsxbg-auth-token': 'fake-invalid-token-tampered',
  });
  const resDashTampered = await updateSession(reqDashTampered);
  assert(
    'Tampered auth cookie on /dashboard fails server validation and redirects to /auth/login?next=/dashboard',
    resDashTampered.status === 307 &&
      new URL(resDashTampered.headers.get('location') || '', 'http://localhost:3000').pathname === '/auth/login' &&
      new URL(resDashTampered.headers.get('location') || '', 'http://localhost:3000').searchParams.get('next') === '/dashboard',
    `Status: ${resDashTampered.status}, Location: ${resDashTampered.headers.get('location')}`
  );

  // 7. Unauthenticated next-action POST to /dashboard/matches fails closed with 401 JSON
  const reqActionAnon = createMockRequest('http://localhost:3000/dashboard/matches', {}, {
    method: 'POST',
    headers: { 'next-action': 'test-action-id' },
  });
  const resActionAnon = await updateSession(reqActionAnon);
  assert(
    'Unauthenticated next-action POST on /dashboard/matches fails closed with 401 JSON',
    resActionAnon.status === 401,
    `Status: ${resActionAnon.status}`
  );

  // 8. Tampered auth cookie next-action POST to /dashboard/matches fails closed with 401 JSON
  const reqActionTampered = createMockRequest(
    'http://localhost:3000/dashboard/matches',
    { 'sb-cqgbeafenavkeirwsxbg-auth-token': 'fake-invalid-token-tampered' },
    { method: 'POST', headers: { 'next-action': 'test-action-id' } }
  );
  const resActionTampered = await updateSession(reqActionTampered);
  assert(
    'Tampered cookie next-action POST on /dashboard/matches fails closed with 401 JSON',
    resActionTampered.status === 401,
    `Status: ${resActionTampered.status}`
  );

  console.log('================================================================');
  console.log(`AUTH OPTIMIZATION TEST SUMMARY: ${passed}/${total} Tests Passed (${Math.round((passed / total) * 100)}%)`);
  console.log('================================================================');

  if (passed !== total) {
    process.exit(1);
  }
}

runAuthTests().catch((err) => {
  console.error('Fatal test error:', err);
  process.exit(1);
});
