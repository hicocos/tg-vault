import crypto from 'node:crypto';

export interface WebSessionRepository {
    insert(tokenHash: string, expiresAt: Date): Promise<void>;
    find(tokenHash: string | null): Promise<{ setupRequired: boolean; expiresAt: Date | null }>;
    remove(tokenHash: string): Promise<void>;
}

function hashToken(token: string): string {
    return crypto.createHash('sha256').update(token).digest('hex');
}

export function createWebSessionStore(repository: WebSessionRepository) {
    return {
        async issue(expiresAt: Date, randomBytes: (size: number) => Buffer = crypto.randomBytes) {
            const token = randomBytes(32).toString('hex');
            await repository.insert(hashToken(token), expiresAt);
            return { token, expiresAt };
        },
        async status(token: string | undefined, now = new Date()) {
            const tokenHash = token ? hashToken(token) : null;
            const session = await repository.find(tokenHash);
            if (session.setupRequired) return 'setup';
            if (!tokenHash) return 'missing';
            if (!session.expiresAt) return 'invalid';
            if (now >= session.expiresAt) {
                await repository.remove(tokenHash);
                return 'invalid';
            }
            return 'authenticated';
        },
        revoke(token: string): Promise<void> {
            return repository.remove(hashToken(token));
        },
    };
}

export const hashWebSessionToken = hashToken;
