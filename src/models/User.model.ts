import mongoose, { Document, Schema, Model } from 'mongoose';
import bcrypt from 'bcryptjs';
import config from '../config';
import { notificationPreferencesSchema, NotificationPreferences } from './notificationPreferences.schema';
import type { NativePushDevice } from '../services/nativePushDevices';

export type OnlineStatus = 'online' | 'idle' | 'away' | 'busy' | 'offline' | 'do_not_disturb';

export interface ISocialLink {
  label: string;
  url: string;
}

export interface IPersonalInfo {
  bio?: string;
  phone?: string;
  phoneCountryCode?: string;
  location?: string;
  timezone?: string;
  language?: string;
  dateOfBirth?: Date;
  gender?: string;
  jobTitle?: string;
  department?: string;
  linkedIn?: string;
  website?: string;
  socialLinks?: ISocialLink[];
}

export interface IPushSubscription {
  endpoint: string;
  keys: {
    p256dh: string;
    auth: string;
  };
  deviceHint?: string;
  createdAt?: Date;
}

export interface IUser extends Document {
  name: string;
  email: string;
  password?: string;
  passwordHash?: string;
  otpCode?: string;
  otpExpiresAt?: Date;
  googleId?: string;
  emailVerified: boolean;
  avatar?: string;
  role: "customer" | "employee" | "admin" | "super_admin" | "driver";
  isActive: boolean;
  suspendedByOffboard?: boolean;
  isApproved: boolean;
  organizationId?: mongoose.Types.ObjectId;
  organizationRole?: string;
  assignedLocationId?: mongoose.Types.ObjectId | null;
  defaultLeaderboardLane?: 'auto' | 'sales' | 'online' | 'finance';
  // Transportation/Driver Review capability scoped per organization.
  // This deliberately does NOT change role or organizationRole, so the user's
  // access to unrelated modules remains unchanged.
  dispatcherOrganizationIds?: mongoose.Types.ObjectId[];
  // Finance access (2026-11-21): staff who can send payment requests, cancel
  // and refund in these dealerships. Admins always can. Given by a dealership
  // admin on the Members page; never changeable from a profile.
  financeOrganizationIds?: mongoose.Types.ObjectId[];
  oneRoomAccess?: { organizationId: mongoose.Types.ObjectId; feature: string; allowed: boolean }[];

  onlineStatus: OnlineStatus;
  customStatus?: string;
  statusIsManual: boolean;
  personalInfo?: IPersonalInfo;
  lastActive?: Date;
  lastInteractionAt?: Date;
  lastDeviceType?: 'mobile' | 'desktop';
  lastPasswordChange?: Date;
  breakStatus?: {
    isOnBreak: boolean;
    startedAt?: Date;
  };
  statusExpiresAt?: Date;
  onboardingCompleted: boolean;
  employmentLocationType: "onsite" | "remote";
  locationConsent?: {
    granted: boolean;
    grantedAt?: Date;
    deviceHint?: string;
  };
  locationSharingOptOut?: boolean;
  locationRequiredOverride?: 'default' | 'required' | 'exempt';
  monitoringModeOverride?: 'default' | 'off' | 'always' | 'switching';

  passwordResetToken?: string;
  passwordResetExpires?: Date;
  createdAt: Date;
  updatedAt: Date;
  theme: "light" | "dark";

  referralCode?: string;
  walletBalance: number;
  totalEarned: number;

  notificationPreferences: NotificationPreferences;
  stripeConnectAccountId?: string;
  pushSubscriptions: IPushSubscription[];
  nativePushDevices: NativePushDevice[];
  signatureDataUrl?: string | null;
  signatureUpdatedAt?: Date | null;
  isPasswordMatch(password: string): Promise<boolean>;
}

export interface IUserModel extends Model<IUser> {
  isEmailTaken(email: string, excludeUserId?: string): Promise<boolean>;
}

const UserSchema = new Schema(
  {
    name: {
      type: String,
      required: true,
      trim: true,
    },
    email: {
      type: String,
      required: true,
      unique: true,
      trim: true,
      lowercase: true,
    },
    emailVerified: {
      type: Boolean,
      default: false,
    },
    password: {
      type: String,
      required: false,
      private: true,
      select: false,
    },
    passwordHash: {
      type: String,
      required: false,
      private: true,
      select: false,
    },
    otpCode: {
      type: String,
      private: true,
      select: false,
    },
    otpExpiresAt: {
      type: Date,
      private: true,
      select: false,
    },
    googleId: {
      type: String,
      unique: true,
      sparse: true,
      index: true,
    },
    avatar: {
      type: String,
      default: null,
    },
    role: {
      type: String,
      enum: ['customer', 'employee', 'admin', 'super_admin', 'driver'],
      default: 'customer',
    },
    isActive: {
      type: Boolean,
      default: true,
    },
    suspendedByOffboard: {
      type: Boolean,
    },
    isApproved: {
      type: Boolean,
      default: true,
    },
    organizationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Organization',
      index: true,
    },
    organizationRole: {
      type: String,
    },
    assignedLocationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'CrmLocation',
      default: null,
    },
    defaultLeaderboardLane: {
      type: String,
      enum: ['auto', 'sales', 'online', 'finance'],
      default: 'auto',
    },
    dispatcherOrganizationIds: [{
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Organization',
    }],
    financeOrganizationIds: [{
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Organization',
    }],
    // One Room features an admin gave or removed by hand (see utils/oneRoomAccess).
    oneRoomAccess: [{
      _id: false,
      organizationId: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true },
      feature: { type: String, required: true },
      allowed: { type: Boolean, required: true },
    }],
    onboardingCompleted: {
      type: Boolean,
      default: false,
    },

    onlineStatus: {
      type: String,
      enum: ['online', 'idle', 'away', 'busy', 'offline', 'do_not_disturb'],
      default: 'offline',
    },
    customStatus: {
      type: String,
      maxlength: 100,
    },
    statusIsManual: {
      type: Boolean,
      default: false,
    },
    personalInfo: {
      bio: { type: String, maxlength: 500 },
      phone: { type: String },
      phoneCountryCode: { type: String, default: '' },
      location: { type: String },
      timezone: { type: String },
      language: { type: String, default: 'en' },
      dateOfBirth: { type: Date },
      gender: { type: String, enum: ['', 'male', 'female', 'prefer-not-to-say'], default: '' },
      jobTitle: { type: String },
      department: { type: String },
      linkedIn: { type: String },
      website: { type: String },
      socialLinks: [{
        label: { type: String },
        url: { type: String },
      }],
    },
    lastActive: {
      type: Date,
      default: Date.now,
    },
    lastInteractionAt: {
      type: Date,
      default: Date.now,
    },
    lastDeviceType: {
      type: String,
      enum: ['mobile', 'desktop'],
    },
    breakStatus: {
      isOnBreak: { type: Boolean, default: false },
      startedAt: { type: Date },
    },
    statusExpiresAt: {
      type: Date,
      default: null,
    },
    employmentLocationType: {
      type: String,
      enum: ['onsite', 'remote'],
      default: 'remote',
    },
    locationConsent: {
      granted: { type: Boolean, default: false },
      grantedAt: { type: Date },
      deviceHint: { type: String },
    },
    locationSharingOptOut: {
      type: Boolean,
      default: false,
    },
    locationRequiredOverride: {
      // Per-account exception on top of the department-level "Require
      // Location for TimeProof" toggle — 'default' follows whatever the
      // user's department is set to; 'required'/'exempt' force the outcome
      // for this one person regardless of their department's setting. See
      // isLocationRequiredForUser in config/departmentMonitoring.ts.
      type: String,
      enum: ['default', 'required', 'exempt'],
      default: 'default',
    },
    monitoringModeOverride: {
      type: String,
      enum: ['default', 'off', 'always', 'switching'],
      default: 'default',
    },
    lastPasswordChange: {
      type: Date,
    },

    passwordResetToken: {
      type: String,
      private: true,
      select: false,
    },
    passwordResetExpires: {
      type: Date,
      private: true,
      select: false,
    },
    theme: {
      type: String,
      enum: ['light', 'dark'],
      default: 'light',
    },

    referralCode: {
      type: String,
      unique: true,
      sparse: true,
      trim: true,
      uppercase: true
    },
    walletBalance: {
      type: Number,
      default: 0,
      min: 0
    },
    totalEarned: {
      type: Number,
      default: 0,
    },

    notificationPreferences: {
      type: notificationPreferencesSchema,
      default: () => ({}),
    },
    stripeConnectAccountId: {
      type: String,
      trim: true,
    },
    pushSubscriptions: [
      {
        endpoint: { type: String, required: true },
        keys: {
          p256dh: { type: String, required: true },
          auth: { type: String, required: true },
        },
        deviceHint: { type: String },
        createdAt: { type: Date, default: Date.now },
      },
    ],
    nativePushDevices: [
      {
        _id: false,
        token: { type: String, required: true },
        platform: { type: String, enum: ['ios'], required: true },
        environment: { type: String, enum: ['production', 'sandbox'] },
        appSource: { type: String, enum: ['main', 'supraspace'] },
        bundleId: { type: String },
        createdAt: { type: Date, default: Date.now },
        updatedAt: { type: Date, default: Date.now },
      },
    ],

    // Digital signature (Create Load e-sign)
    signatureDataUrl: {
      type: String,
      default: null,
      maxlength: 200000,
    },
    signatureUpdatedAt: {
      type: Date,
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

UserSchema.statics.isEmailTaken = async function (
  email: string,
  excludeUserId?: string
): Promise<boolean> {
  const user = await this.findOne({ email, _id: { $ne: excludeUserId } });
  return !!user;
};

UserSchema.pre<IUser>('save', async function (next) {
  const user = this;

  if (user.isModified('password') && user.password) {
    user.password = await bcrypt.hash(user.password, Number(config.bcryptSaltRounds));
  }

  if (user.isNew && !user.referralCode) {
    let baseName = user.name ? user.name.split(' ')[0].replace(/[^a-zA-Z]/g, '').toUpperCase() : 'USER';
    if (baseName.length < 2) baseName = 'USER';

    let codeUnique = false;
    let attempts = 0;
    while (!codeUnique && attempts < 10) {
      const random3Digits = Math.floor(100 + Math.random() * 900);
      const candidateCode = `AAU-${baseName}-${random3Digits}`;

      const User = this.constructor as mongoose.Model<IUser>;
      const existingUser = await User.findOne({ referralCode: candidateCode });
      if (!existingUser) {
        user.referralCode = candidateCode;
        codeUnique = true;
      }
      attempts++;
    }
    // Fallback if 10 collisions happen (incredibly rare)
    if (!codeUnique) {
      user.referralCode = `AAU-${baseName}-${Date.now().toString().slice(-4)}`;
    }
  }

  next();
});

// Keep signatureUpdatedAt in sync with signature changes
UserSchema.pre<IUser>('save', function (next) {
  if (this.isModified('signatureDataUrl')) {
    this.signatureUpdatedAt = this.signatureDataUrl ? new Date() : null;
  }
  next();
});

// Instance method to compare password
UserSchema.methods.isPasswordMatch = async function (password: string): Promise<boolean> {
  const user = this as IUser;
  return bcrypt.compare(password, user.password!);
};

// Backs the org-drivers directory lookup (User.find({ organizationId, role,
// isActive })) — without this, that query only narrows on the single-field
// organizationId index and filters role/isActive in memory.
UserSchema.index({ organizationId: 1, role: 1, isActive: 1 });
UserSchema.index({ 'nativePushDevices.token': 1 });

const User = mongoose.model<IUser, IUserModel>('User', UserSchema);

export default User;