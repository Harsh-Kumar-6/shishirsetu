// Request validation shared by the API and the frontend forms.
import { z } from 'zod';
import { CANCEL_REASONS, PRIORITIES, WARDS } from './types';

export const NeedsSchema = z.object({
  ward: z.enum(WARDS),
  equipment: z.array(z.string().min(1).max(20)).max(6).default([]),
  department: z.string().min(1).max(20).optional(),
});

export const PatientSchema = z.object({
  label: z.string().min(1).max(80),
  ageYears: z.number().min(0).max(120).optional(),
  sex: z.enum(['M', 'F', 'O']).optional(),
  spo2: z.number().min(30).max(100).optional(),
  rr: z.number().min(0).max(120).optional(),
  notes: z.string().max(2000).optional(),
});

export const CreateReferralSchema = z.object({
  priority: z.enum(PRIORITIES),
  needs: NeedsSchema,
  patient: PatientSchema,
  /** Required for the control room; others default to their own hospital. */
  fromHospitalId: z.string().min(1).max(10).optional(),
  /** Doctor's pick from the ranked list; the saga tries it first if still eligible. */
  preferredHospitalId: z.string().min(1).max(10).optional(),
});

export const CancelReferralSchema = z.object({
  reasonCode: z.enum(CANCEL_REASONS).optional(),
  reason: z.string().trim().max(300).optional(),
});

export const MedGivenSchema = z.object({
  id: z.string().min(1).max(64),
  drug: z.string().trim().min(1).max(80),
  dose: z.string().trim().min(1).max(60),
  route: z.string().trim().max(30).optional(),
  at: z.string().datetime(),
  by: z.string().min(1).max(80).optional(),
});

export const IsbarSchema = z.object({
  situation: z.string().trim().max(1000).default(''),
  background: z.string().trim().max(1000).default(''),
  assessment: z.string().trim().max(1000).default(''),
  recommendation: z.string().trim().max(1000).default(''),
  medsGiven: z.array(MedGivenSchema).max(40).default([]),
});

export const EnRouteEntrySchema = z.object({
  id: z.string().min(1).max(64),
  kind: z.enum(['med', 'o2', 'vital', 'note']),
  text: z.string().trim().min(1).max(400),
  spo2: z.number().min(30).max(100).optional(),
  rr: z.number().min(0).max(120).optional(),
  at: z.string().datetime().optional(),
});

export const MatchSchema = z.object({
  needs: NeedsSchema,
  priority: z.enum(PRIORITIES).optional(),
  fromHospitalId: z.string().min(1).max(10).optional(),
});

export const CapacityChangeSchema = z
  .object({
    ward: z.enum(WARDS),
    occupiedDelta: z.number().int().min(-20).max(20).default(0),
    totalDelta: z.number().int().min(-20).max(20).default(0),
    /** Walk-in when every free bed is held: give it the hold furthest from arriving, reroute that referral. */
    force: z.boolean().optional(),
  })
  .refine((v) => v.occupiedDelta !== 0 || v.totalDelta !== 0, 'Nothing to change');

export const ResourcesSchema = z.object({
  o2Hours: z.number().min(0).max(240).optional(),
  department: z.object({ code: z.string().min(1).max(20), onDutyUntil: z.string().datetime().nullable() }).optional(),
  equipment: z.object({ code: z.string().min(1).max(20), working: z.number().int().min(0).max(500) }).optional(),
});

export const HoldSchema = z.object({
  hospitalId: z.string().min(1).max(10),
  /** Idempotency: same (referral, attempt) retried = same result. */
  attempt: z.number().int().min(1).max(1000),
});

