import mongoose, { Schema, Document } from 'mongoose';

export interface IScanCell {
  lat: number;
  lng: number;
  radius: number;
  /** Searches finished in this cell, and how many places they located in it. */
  done: number;
  hits: number;
}

/** One area scan: every topic searched in every cell of the area. */
export interface IScan extends Document {
  label: string;
  keywords: string[];
  centre: { lat: number; lng: number; radius: number };
  /** District/city outline; results outside it are dropped. GeoJSON order. */
  area?: number[][][][];
  cells: IScanCell[];
  total: number;
  done: number;
  failed: number;
  /** New places stored, places already on file, and new places fully audited. */
  found: number;
  known: number;
  enriched: number;
  status: 'running' | 'completed' | 'cancelled' | 'blocked';
  last_error?: string;
  finished_at?: Date;
  created_at: Date;
}

const count = { type: Number, default: 0 };

const ScanSchema = new Schema<IScan>(
  {
    label: { type: String, required: true },
    keywords: [String],
    centre: { lat: Number, lng: Number, radius: Number },
    area: { type: Schema.Types.Mixed },
    cells: [{ _id: false, lat: Number, lng: Number, radius: Number, done: count, hits: count }],
    total: { type: Number, required: true },
    done: count,
    failed: count,
    found: count,
    known: count,
    enriched: count,
    status: { type: String, enum: ['running', 'completed', 'cancelled', 'blocked'], default: 'running' },
    last_error: String,
    finished_at: Date,
  },
  { timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' } }
);
ScanSchema.index({ created_at: -1 });

export const Scan = mongoose.model<IScan>('Scan', ScanSchema);
