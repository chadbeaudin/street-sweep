import fs from 'fs';
import path from 'path';

const root = path.join(__dirname, '..');
const workflow = fs.readFileSync(path.join(root, '.github/workflows/docker-publish.yml'), 'utf8');
const workflowsDir = path.join(root, '.github/workflows');
const allWorkflows = fs.readdirSync(workflowsDir).map(f => fs.readFileSync(path.join(workflowsDir, f), 'utf8')).join('\n');
const dockerfile = fs.readFileSync(path.join(root, 'Dockerfile'), 'utf8');
const flyToml = fs.readFileSync(path.join(root, 'fly.toml'), 'utf8');
const unraidTemplate = fs.readFileSync(path.join(root, 'templates/streetsweep-worker.xml'), 'utf8');

function jobBlock(name: string): string {
    const match = workflow.match(new RegExp(`^  ${name}:\\n((?:    .*\\n|\\s*\\n)*)`, 'm'));
    if (!match) throw new Error(`job ${name} not found`);
    return match[1];
}

describe('deploy config', () => {
    it('pins every action to a full commit SHA (#198)', () => {
        const uses = [...allWorkflows.matchAll(/uses: (\S+)/g)].map(m => m[1]);
        expect(uses.length).toBeGreaterThan(0);
        for (const ref of uses) expect(ref).toMatch(/@[0-9a-f]{40}$/);
    });

    it('defaults the token to read-only and grants write only to deploy-fly (#198)', () => {
        expect(workflow).toMatch(/^permissions:\n  contents: read$/m);
        expect(jobBlock('deploy-fly')).toMatch(/permissions:\n\s+contents: write/);
        for (const job of ['test', 'build-and-push', 'publish-dockerhub']) expect(jobBlock(job)).not.toContain('contents: write');
    });

    it('only publishes the DockerHub :latest image the worker auto-pulls after tests pass', () => {
        const job = jobBlock('publish-dockerhub');
        expect(job).toMatch(/needs: \[.*\btest\b.*\]/);
        expect(job).toContain('docker.io/bigtimber/streetsweep:latest');
    });

    it('no longer runs the worker on Fly', () => {
        expect(flyToml).not.toMatch(/^\s*worker\s*=/m);
        expect(flyToml).not.toMatch(/processes = \['worker'\]/);
    });

    it('deploys the Unraid worker from the published image and runs the tick loop', () => {
        expect(unraidTemplate).toContain('<Repository>bigtimber/streetsweep:latest</Repository>');
        expect(unraidTemplate).toContain("<PostArgs>sh -c 'node server.js &amp; sleep 5 &amp;&amp; node scripts/worker-tick-loop.js'</PostArgs>");
        expect(fs.existsSync(path.join(root, 'public/icons/icon-512.png'))).toBe(true);
    });

    it('reaches Postgres by its certificate hostname, mapped to the LAN IP', () => {
        expect(unraidTemplate).toMatch(/<ExtraParams>[^<]*--add-host=postgres\.bigtimber\.cloud:192\.168\.1\.138[^<]*<\/ExtraParams>/);
        expect(unraidTemplate).toContain('@postgres.bigtimber.cloud:5435/postgres?sslmode=verify-full');
    });

    it("inherits the host's timezone, which Unraid passes to every container as TZ", () => {
        expect(unraidTemplate).not.toContain('Target="TZ"');
    });

    it('binds the server to all interfaces so the worker tick loop can reach it on localhost', () => {
        expect(dockerfile).toMatch(/^ENV HOSTNAME 0\.0\.0\.0$/m);
    });

    it('scans the locked packages and the image before anything can be pushed or deployed (#338)', () => {
        const job = jobBlock('build-and-push');
        const order = ['Scan locked packages', 'name: Build\n', 'Scan image', 'name: Push\n'].map(step => job.indexOf(step));
        expect(order).not.toContain(-1);
        expect(order).toEqual([...order].sort((a, b) => a - b));
        expect(job.match(/severity-cutoff: high/g)).toHaveLength(2);
        expect(job).not.toMatch(/fail-build: false|continue-on-error|push: true/);
        for (const name of ['deploy-fly', 'publish-dockerhub']) expect(jobBlock(name)).toMatch(/needs: \[.*build-and-push.*\]/);
    });

    it('scans pull requests too, without pushing or signing in (#338)', () => {
        const job = jobBlock('build-and-push');
        expect(job).not.toMatch(/^    if:/m);
        for (const step of ['Login to Fly registry', 'Push']) expect(job).toContain(`name: ${step}\n        if: env.ON_MAIN == 'true'`);
    });

    it('runs the same Node version in CI and in the container (#339)', () => {
        const versions = [...allWorkflows.matchAll(/node-version: '(\d+)'/g), ...dockerfile.matchAll(/^FROM node:(\d+)-slim/gm)].map(m => m[1]);
        expect(versions.length).toBeGreaterThan(4);
        expect(new Set(versions).size).toBe(1);
    });
});
