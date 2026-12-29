import { createHash, randomBytes } from 'crypto';
import { test, expect } from './app';

const APP = { 'user-agent': 'Mozilla/5.0 (Linux; Android 15) StreetSweepAndroid/1.0' };

test('the Android app trades its one-time code for a session, once, by POST only', async ({ page, rider, playwright, baseURL }) => {
    void rider;
    const verifier = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const handoff = await (await page.request.get(`/api/auth/mobile/complete?challenge=${challenge}`)).text();
    const code = /code=([A-Za-z0-9_-]+)#Intent/.exec(handoff)![1];

    const app = await playwright.request.newContext({ baseURL, extraHTTPHeaders: APP });
    const exchange = (form: Record<string, string>) => app.post('/api/auth/mobile/exchange', { form, maxRedirects: 0 });
    expect((await app.get(`/api/auth/mobile/exchange?code=${code}&verifier=${verifier}`)).status()).toBe(405);

    const ok = await exchange({ code, verifier });
    expect(ok.status()).toBe(303);
    expect(ok.headers().location).not.toContain('mobileAuthError');
    expect((await app.get('/api/account')).status()).toBe(200);

    expect((await exchange({ code, verifier })).headers().location).toContain('mobileAuthError=1');
    await app.dispose();
});

test('an ordinary browser cannot use the app\'s code', async ({ page, rider }) => {
    void rider;
    const res = await page.request.post('/api/auth/mobile/exchange', { form: { code: 'x', verifier: 'y'.repeat(43) }, maxRedirects: 0 });
    expect(res.headers().location).toContain('mobileAuthError=1');
});
