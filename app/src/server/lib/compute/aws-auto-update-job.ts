import { createHash } from 'node:crypto';

interface AutomaticJobFields {
    computerId: string;
    sourceGeneration: number;
    sourceLeaseEpoch: number;
}

// The name survives app restarts and distinguishes open-driven jobs from the
// operator's randomly named repairs. Bind it to the retained source epoch and target.
export function automaticJobId(fields: AutomaticJobFields, amiId: string): string {
    const hex = createHash('sha256').update(JSON.stringify([
        'aws-image-update-on-open-v1', fields.computerId, fields.sourceGeneration, fields.sourceLeaseEpoch, amiId,
    ])).digest('hex');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export function isAutomaticImageJob(job: AutomaticJobFields & { jobId: string; targetRelease: { amiId: string } }) {
    return job.jobId === automaticJobId(job, job.targetRelease.amiId);
}
