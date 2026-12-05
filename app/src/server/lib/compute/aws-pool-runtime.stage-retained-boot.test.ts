/** createPoolDeps().validateCapacity under the staging retained boot: only the pause terms are dropped; the count is not. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./ready-pool', async original => ({ ...await original<typeof import('./ready-pool')>(), readPoolDemand: vi.fn() }));
vi.mock('./placement', async original => ({ ...await original<typeof import('./placement')>(), readPoolMigrationReservations: vi.fn() }));

import { PoolCapacityPressure } from './aws-pool-errors';
import { createPoolDeps } from './aws-pool-runtime';
import { readPoolMigrationReservations, type AdmissionLock, type Placement, type PlacementDb, type PlacementExecutor } from './placement';
import { readPoolDemand } from './ready-pool';

const p = { computerId: '9cbb45b7-706f-4f9f-a32f-f8c1a5e0e871', region: 'ap-south-1', zoneId: 'aps1-az1', instanceType: 'm6i.large' } as Placement;
const tx = {} as PlacementExecutor, lock = {} as AdmissionLock, db = {} as PlacementDb;
const demand = (over: Record<string, unknown> = {}) => ({ vcpuInUse: 2, regionVcpuCap: 16, demandVcpu: 0, killSwitch: true, ...over }) as never;

describe('pool capacity validation of the staging retained boot', () => {
    beforeEach(() => { vi.mocked(readPoolMigrationReservations).mockResolvedValue(0); });

    it('the pause still refuses an ordinary open (env or pool demand kill switch)', async () => {
        vi.mocked(readPoolDemand).mockResolvedValue(demand());
        await expect(createPoolDeps(db, { EZIL_AWS_KILL_SWITCH: '1' }).validateCapacity!(tx, p, lock, null)).rejects.toThrow(/open_pool_capacity/);
        await expect(createPoolDeps(db, { EZIL_AWS_KILL_SWITCH: '0' }).validateCapacity!(tx, p, lock, null)).rejects.toThrow(/open_pool_capacity/);
    });

    it('the retained boot passes the pause terms when the region has room', async () => {
        vi.mocked(readPoolDemand).mockResolvedValue(demand());
        await expect(createPoolDeps(db, { EZIL_AWS_KILL_SWITCH: '1' }).validateCapacity!(tx, p, lock, null, { stageRetainedBoot: true })).resolves.toBeUndefined();
    });

    it('the retained boot is still counted: a full region is capacity pressure', async () => {
        vi.mocked(readPoolDemand).mockResolvedValue(demand({ vcpuInUse: 16, demandVcpu: 2 }));
        await expect(createPoolDeps(db, { EZIL_AWS_KILL_SWITCH: '1' }).validateCapacity!(tx, p, lock, null, { stageRetainedBoot: true }))
            .rejects.toBeInstanceOf(PoolCapacityPressure);
    });

    it('an unreadable migration reservation count still refuses', async () => {
        vi.mocked(readPoolDemand).mockResolvedValue(demand());
        vi.mocked(readPoolMigrationReservations).mockResolvedValue(-1);
        await expect(createPoolDeps(db, { EZIL_AWS_KILL_SWITCH: '1' }).validateCapacity!(tx, p, lock, null, { stageRetainedBoot: true })).rejects.toThrow(/open_pool_capacity/);
    });
});
