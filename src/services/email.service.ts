import nodemailer from 'nodemailer';
import MailComposer from 'nodemailer/lib/mail-composer';
import jwt from 'jsonwebtoken';
import config from '../config';
import { ApiError } from '../utils/ApiError';
import { IAppointment } from '../models/Appointment.model';
import { IUser } from '../models/User.model';
import ical, { ICalAttendeeStatus, ICalAttendeeRole, ICalEventStatus, ICalAlarmType, ICalCalendarMethod } from 'ical-generator';
import { google } from 'googleapis';
import OrgLeadConfig from '../models/OrgLeadConfig.model';
import Organization from '../models/Organization.model';
import Vehicle from '../models/Vehicle.model';
import EmailOptOut from '../models/EmailOptOut.model';
import { decrypt } from '../utils/crypto';
import { CALENDAR_TZ } from '../constants/calendarTimezone';
import { resolveReviewLink } from './communication.service';
import { isDemoPhone } from '../utils/demoPhone';
import { isLocalUiAcceptanceMode } from '../utils/aiOutboundSafety';
import { withRetry } from '../utils/withRetry';
import logger from '../utils/logger';
import { assertContactAllowed } from './contactRestriction.service';
import { normalizeIdentityEmail } from '../utils/contactIdentity';
import {
    appointmentEmailIntro,
    appointmentHidesMeetingLink,
    appointmentMessagesOff,
    appointmentTypeLabel,
    isRemoteAppointmentType,
} from '../utils/appointmentType';

interface EmailOptions {
    to: string;
    subject: string;
    text: string;
    html?: string;
    icalEvent?: any;
    organizationId?: string;
    headers?: Record<string, string>;
    purpose?: string;
}

export interface CampaignEmailInput {
    to: string;
    phone?: string;
    customerName?: string;
    greetingName?: string;
    subject: string;
    greetingText: string;
    bannerImageUrl?: string;
    bodyText: string;
    bodyHtml?: string;
    signOffText?: string;
    organizationId: string;
    leadId?: string;
}

export interface RenderedCampaignEmail {
    subject: string;
    html: string;
    text: string;
    headers: Record<string, string>;
    greetingName: string;
    imageCount: number;
    missingMailingAddress: boolean;
}

function escapeHtml(value: string): string {
    return value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

export function resolveCampaignGreetingName(opts: { greetingName?: string; customerName?: string }): string {
    const explicit = String(opts.greetingName || '').trim();
    if (explicit) return explicit;
    return String(opts.customerName || '').trim().split(/\s+/)[0] || 'there';
}

export function campaignGreetingNameFor(firstName: unknown): string {
    return String(firstName ?? '').trim() || 'there';
}

export function withImageAltText(html: string, altText: string): string {
    return html.replace(/<img\b([^>]*?)\s*\/?>/gi, (tag, attrs: string) => {
        if (/\balt\s*=\s*"[^"]+"/i.test(attrs)) return tag;
        const withoutEmptyAlt = attrs.replace(/\s+alt\s*=\s*"[^"]*"/i, '');
        return `<img${withoutEmptyAlt} alt="${altText}" />`;
    });
}

export async function buildGmailRawMessage(options: EmailOptions): Promise<string> {
    const composer = new MailComposer({
        to: options.to,
        subject: options.subject,
        text: options.text,
        html: options.html || options.text,
        headers: options.headers,
        alternatives: options.icalEvent
            ? [{ contentType: 'text/calendar; charset="utf-8"; method=REQUEST', content: options.icalEvent.toString() }]
            : undefined,
        disableFileAccess: true,
        disableUrlAccess: true,
    });
    const message: Buffer = await new Promise((resolve, reject) => {
        composer.compile().build((err, built) => (err ? reject(err) : resolve(built)));
    });
    const rendered = message.toString('utf8');
    const headerEnd = rendered.indexOf('\r\n\r\n');
    const headerBlock = rendered.slice(0, headerEnd).replace(/^Message-ID:.*(?:\r\n[ \t].*)*\r\n?/im, '');
    const finalMessage = `${headerBlock.replace(/\r\n$/, '')}${rendered.slice(headerEnd)}`;
    return Buffer.from(finalMessage, 'utf8')
        .toString('base64')
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '');
}

interface IEmailOrganizer {
    name: string;
    email: string;
}

export async function isEmailOptedOut(orgId: any, email: string): Promise<boolean> {
    const record: any = await EmailOptOut.findOne({
        organizationId: String(orgId),
        email: String(email || '').trim().toLowerCase(),
    })
        .select('optedOut')
        .lean();
    return Boolean(record?.optedOut);
}

/**
 * Email addresses stay out of the server log (2026-12-09): only the part after
 * "@" is kept, so a problem with one email provider can still be seen.
 */
const hideAddresses = (text: string): string => text.replace(/[^\s<>"'(),;:]+@(?=[^\s<>"'(),;:]+)/g, '[email]@');

/** Who an email went to, for the log: "[email]@gmail.com" for each address. */
function recipientsForLog(to: unknown): string {
    return String(to ?? '')
        .split(',')
        .filter((one) => one.trim())
        .map((one) => {
            const domain = /@([^\s<>"'(),;:]+)/.exec(one)?.[1];
            return domain ? `[email]@${domain}` : '[email]';
        })
        .join(', ');
}

/** A sending error for the log. A mail server's error repeats the address it refused, so addresses are hidden. */
function sendErrorForLog(error: any) {
    return {
        name: error?.name,
        message: hideAddresses(String(error?.message ?? '')),
        code: error?.code,
        responseCode: error?.responseCode,
        command: error?.command,
        ...(typeof error?.response === 'string' ? { response: hideAddresses(error.response) } : {}),
        stack: hideAddresses(String(error?.stack ?? '')),
    };
}

class EmailService {
    private transporter: nodemailer.Transporter;

    constructor() {
        this.transporter = nodemailer.createTransport({
            host: config.email.host,
            port: config.email.port,
            secure: config.email.port === 465,
            auth: {
                user: config.email.user,
                pass: config.email.pass,
            }
        });
    }

    /**
     * Resolve a tenant's display name for use in dealer-facing copy
     * (email templates, calendar invites, etc). Falls back when no
     * organizationId is provided or the org/name can't be found.
     */
    private async resolveMailingAddress(organizationId?: string): Promise<string> {
        if (!organizationId) return '';
        try {
            const org = await Organization.findById(organizationId).select('metadata').lean();
            return String((org?.metadata as any)?.physicalMailingAddress || '').trim();
        } catch {
            return '';
        }
    }

    private async assertAppointmentRecipientAllowed(appointment: any, recipientEmail: string, organizationId: string | undefined, purpose: string): Promise<void> {
        const booking = appointment?.customerBooking || {};
        const recipient = normalizeIdentityEmail(recipientEmail);
        const isCustomer = Boolean(recipient) && recipient === normalizeIdentityEmail(booking.email);
        if (isCustomer && appointmentMessagesOff(appointment)) {
            throw new ApiError(409, 'Customer messages are turned off for this appointment.');
        }
        await assertContactAllowed({
            organizationId: organizationId || appointment?.organizationId,
            email: recipientEmail,
            ...(isCustomer ? { phone: booking.phone, leadId: appointment?.leadId } : {}),
        }, { channel: 'email', purpose, actor: { kind: 'system', userId: 'system', name: null } });
    }

    private async resolveDealerName(organizationId?: string, fallback: string = 'Your Dealership'): Promise<string> {
        if (!organizationId) return fallback;
        try {
            const org = await Organization.findById(organizationId).select('name').lean();
            return org?.name || fallback;
        } catch {
            return fallback;
        }
    }

    private async getOrgOAuth2Client(organizationId: string) {
        const orgConfig = await OrgLeadConfig.findOne({ organizationId, isActive: true });
        if (!orgConfig || !orgConfig.refreshToken || !orgConfig.gmailConnected) {
            return null;
        }

        const oauth2Client = new google.auth.OAuth2(
            config.google.clientId,
            config.google.clientSecret,
            config.google.redirectUri
        );

        oauth2Client.setCredentials({
            refresh_token: decrypt(orgConfig.refreshToken),
        });

        oauth2Client.on('tokens', async (tokens) => {
            if (tokens.refresh_token) {
            }
        });

        return oauth2Client;
    }

    private async sendEmailViaGmailApi(oauth2Client: any, options: EmailOptions): Promise<void> {
        const gmail = google.gmail({ version: 'v1', auth: oauth2Client });
        const raw = await buildGmailRawMessage(options);

        await withRetry(() => gmail.users.messages.send({
            userId: 'me',
            requestBody: { raw }
        }));
    }

    /**
     * Generic email sending method with ICS support
     */
    async sendEmail(options: EmailOptions): Promise<void> {
        if (isLocalUiAcceptanceMode()) {
            throw new ApiError(500, '[LOCAL_UI_ACCEPTANCE_MODE] Blocked outbound email send.');
        }

        const { suppressOutboundEmail } = await import('./demoWorkspace.service');
        if (await suppressOutboundEmail({ organizationId: options.organizationId, to: options.to, purpose: options.purpose })) {
            logger.info({ organizationId: options.organizationId, to: recipientsForLog(options.to) }, '[EmailService] Suppressed outbound email for demo workspace');
            return;
        }

        // Attempt Org-Level Gmail API first
        if (options.organizationId) {
            try {
                const oauth2Client = await this.getOrgOAuth2Client(options.organizationId);
                if (oauth2Client) {
                    logger.info({ organizationId: options.organizationId, to: recipientsForLog(options.to) }, '[EmailService] Sending via Gmail API');
                    await this.sendEmailViaGmailApi(oauth2Client, options);
                    return;
                }
            } catch (apiError: any) {
                logger.warn({ err: sendErrorForLog(apiError), organizationId: options.organizationId, to: recipientsForLog(options.to) }, '[EmailService] Gmail API send failed, falling back to SMTP');
            }
        }

        // Fallback to SMTP
        // Service-wide default sender name: resolve the tenant's dealership
        // name when we know which org this email is for, otherwise fall
        // back to the platform brand (there's no single dealership to
        // attribute a generic/system email to).
        const dealerName = await this.resolveDealerName(options.organizationId, 'Suprah.AI');
        const mailOptions: any = {
            from: `${dealerName} <${config.email.user}>`,
            to: options.to,
            subject: options.subject,
            text: options.text,
            html: options.html,
            ...(options.headers ? { headers: options.headers } : {}),
        };

        // Add ICS attachment if provided
        if (options.icalEvent) {
            mailOptions.alternatives = [{
                contentType: 'text/calendar; charset="utf-8"; method=REQUEST',
                content: Buffer.from(options.icalEvent.toString()),
            }];
            mailOptions.attachments = [{
                filename: 'invite.ics',
                content: options.icalEvent.toString(),
                contentType: 'text/calendar; charset="utf-8"; method=REQUEST'
            }];
        }

        try {
            const info = await this.transporter.sendMail(mailOptions);
            logger.info({ messageId: info.messageId, to: recipientsForLog(options.to) }, '[EmailService] Message sent via SMTP');
        } catch (error) {
            logger.error({ err: sendErrorForLog(error), to: recipientsForLog(options.to) }, '[EmailService] Error sending email via SMTP');
            throw new ApiError(500, 'There was an error sending the email.');
        }
    }

    /**
     * Generate ICS calendar event
     */
    private generateICS(
        appointment: IAppointment,
        organizer: IEmailOrganizer,
        guestEmail: string,
        method: 'REQUEST' | 'CANCEL' = 'REQUEST',
        dealerName: string = 'Your Dealership'
    ): any {
        const calendar = ical({
            name: `${dealerName} Appointment`,
            method: method === 'REQUEST' ? ICalCalendarMethod.REQUEST : ICalCalendarMethod.CANCEL
        });

        const event = calendar.createEvent({
            start: appointment.startTime,
            end: appointment.endTime,
            summary: appointment.title,
            description: this.buildEventDescription(appointment, dealerName),
            location: isRemoteAppointmentType(appointment.type) ? '' : (appointment.location || ''),
            url: appointment.meetingLink && !appointmentHidesMeetingLink(appointment.type) ? appointment.meetingLink : undefined,
            organizer: {
                name: organizer.name,
                email: organizer.email
            },
            attendees: [
                {
                    name: guestEmail.split('@')[0],
                    email: guestEmail,
                    rsvp: true,
                    status: ICalAttendeeStatus.NEEDSACTION,
                    role: ICalAttendeeRole.REQ
                }
            ],
            status: method === 'CANCEL' ? ICalEventStatus.CANCELLED : ICalEventStatus.CONFIRMED,
            alarms: [
                {
                    type: ICalAlarmType.display,
                    trigger: 1800,
                    description: `Reminder: ${appointment.title}`
                }
            ]
        });

        event.uid(`appointment-${appointment._id}@suprah.ai`);
        event.sequence(0);

        return calendar;
    }

    /**
     * Build rich event description
     */
    private buildEventDescription(appointment: IAppointment, dealerName: string = 'Your Dealership'): string {
        let description = appointment.description || '';

        if (appointment.notes) {
            description += `\n\nNotes:\n${appointment.notes}`;
        }

        description += `\n\n--- Appointment Details ---`;
        description += `\nType: ${appointment.entryType.charAt(0).toUpperCase() + appointment.entryType.slice(1)}`;
        description += `\nAppointment type: ${appointmentTypeLabel(appointment.type)}`;
        description += `\n${appointmentEmailIntro(appointment.type, '', String(appointment.salesperson?.name || '').trim().split(/\s+/)[0])}`;

        if (appointment.meetingLink && !appointmentHidesMeetingLink(appointment.type)) {
            description += `\n\nJoin Meeting: ${appointment.meetingLink}`;
        }

        description += `\n\nOrganized by ${dealerName}`;

        return description.trim();
    }

    /**
     * Send appointment invitation to external guest WITH ICS ATTACHMENT
     * UPDATED: Removed manual accept/decline buttons - relies on Google Calendar RSVP
     */
    async sendAppointmentInvitation(
        appointment: IAppointment,
        organizer: IEmailOrganizer,
        guestEmail: string,
        token: string,
        organizationId?: string
    ): Promise<void> {
        await this.assertAppointmentRecipientAllowed(appointment, guestEmail, organizationId, 'appointment_invitation');
        const startDate = new Date(appointment.startTime).toLocaleString('en-US', {
            weekday: 'long',
            year: 'numeric',
            month: 'long',
            day: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
            timeZone: CALENDAR_TZ
        });

        const endDate = new Date(appointment.endTime).toLocaleString('en-US', {
            hour: '2-digit',
            minute: '2-digit',
            timeZone: CALENDAR_TZ
        });

        const dealerName = await this.resolveDealerName(organizationId);

        // Generate ICS file
        const icsCalendar = this.generateICS(appointment, organizer, guestEmail, 'REQUEST', dealerName);

        const html = `
            <!DOCTYPE html>
            <html>
            <head>
                <style>
                    body { 
                        font-family: Arial, sans-serif; 
                        line-height: 1.6; 
                        color: #333; 
                        background-color: #f4f4f4;
                        margin: 0;
                        padding: 0;
                    }
                    .container { 
                        max-width: 600px; 
                        margin: 20px auto; 
                        background: white;
                        border-radius: 8px;
                        overflow: hidden;
                        box-shadow: 0 2px 4px rgba(0,0,0,0.1);
                    }
                    .header { 
                        background: #10b981; 
                        color: white; 
                        padding: 30px 20px; 
                        text-align: center;
                    }
                    .header h1 {
                        margin: 0;
                        font-size: 24px;
                    }
                    .content { 
                        padding: 30px; 
                    }
                    .details { 
                        background: #f9fafb; 
                        padding: 20px; 
                        border-radius: 8px; 
                        margin: 20px 0; 
                        border-left: 4px solid #10b981;
                    }
                    .details h2 {
                        margin-top: 0;
                        color: #1f2937;
                        font-size: 20px;
                    }
                    .detail-row { 
                        display: flex; 
                        padding: 10px 0; 
                        border-bottom: 1px solid #e5e7eb; 
                    }
                    .detail-row:last-child {
                        border-bottom: none;
                    }
                    .detail-label { 
                        font-weight: bold; 
                        min-width: 120px;
                        color: #4b5563;
                    }
                    .detail-value {
                        flex: 1;
                        color: #1f2937;
                    }
                    .calendar-section {
                        background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
                        color: white;
                        padding: 24px;
                        border-radius: 8px;
                        margin: 24px 0;
                        text-align: center;
                    }
                    .calendar-section h3 {
                        margin: 0 0 12px 0;
                        font-size: 18px;
                        font-weight: 600;
                    }
                    .calendar-section p {
                        margin: 8px 0;
                        opacity: 0.95;
                        font-size: 14px;
                        line-height: 1.5;
                    }
                    .calendar-icon {
                        font-size: 48px;
                        margin-bottom: 12px;
                    }
                    .info-box {
                        background: #dbeafe;
                        border-left: 4px solid #3b82f6;
                        padding: 16px;
                        margin: 20px 0;
                        border-radius: 4px;
                    }
                    .info-box p {
                        margin: 0;
                        color: #1e40af;
                        font-size: 14px;
                        line-height: 1.6;
                    }
                    .info-box p strong {
                        display: block;
                        margin-bottom: 8px;
                        font-size: 15px;
                    }
                    .footer { 
                        text-align: center; 
                        color: #6b7280; 
                        font-size: 12px; 
                        padding: 20px;
                        background: #f9fafb;
                        border-top: 1px solid #e5e7eb;
                    }
                    .footer p {
                        margin: 5px 0;
                    }
                    .logo {
                        font-size: 32px;
                        margin-bottom: 8px;
                    }
                </style>
            </head>
            <body>
                <div class="container">
                    <div class="header">
                        <div class="logo">${dealerName.toUpperCase()}</div>
                        <h1>You're Invited!</h1>
                        <p style="margin: 8px 0 0 0; opacity: 0.9;">Calendar Invitation</p>
                    </div>
                    
                    <div class="content">
                        <p style="font-size: 16px; margin-bottom: 8px;">Hi there,</p>
                        <p style="font-size: 16px;"><strong>${organizer.name}</strong> has invited you to:</p>
                        <p style="font-size: 16px;">${appointmentEmailIntro(appointment.type, startDate, String(appointment.salesperson?.name || '').trim().split(/\s+/)[0])}</p>
                        
                        <div class="details">
                            <h2>${appointment.title}</h2>
                            ${appointment.description ? `<p style="color: #6b7280; margin: 12px 0;">${appointment.description}</p>` : ''}
                            
                            <div class="detail-row">
                                <span class="detail-label">When:</span>
                                <span class="detail-value">${startDate} - ${endDate}</span>
                            </div>
                            
                            ${appointment.location && !isRemoteAppointmentType(appointment.type) ? `
                                <div class="detail-row">
                                    <span class="detail-label">Where:</span>
                                    <span class="detail-value">${appointment.location}</span>
                                </div>
                            ` : ''}
                            
                            ${appointment.meetingLink && !appointmentHidesMeetingLink(appointment.type) ? `
                                <div class="detail-row">
                                    <span class="detail-label">Meeting Link:</span>
                                    <span class="detail-value"><a href="${appointment.meetingLink}" style="color: #10b981; text-decoration: none;">${appointment.meetingLink}</a></span>
                                </div>
                            ` : ''}
                            
                            <div class="detail-row">
                                <span class="detail-label">Type:</span>
                                <span class="detail-value">${appointmentTypeLabel(appointment.type)}</span>
                            </div>
                            
                            <div class="detail-row">
                                <span class="detail-label">Organizer:</span>
                                <span class="detail-value">${organizer.name} (${organizer.email})</span>
                            </div>
                        </div>

                        <div class="info-box">
                            <p><strong>📎 Calendar Attachment Included</strong></p>
                            <p>This email includes a calendar file (.ics) that works with Google Calendar, Outlook, Apple Calendar, and other calendar apps.</p>
                        </div>

                        <!-- GOOGLE CALENDAR RESPONSE SECTION -->
                        <div class="calendar-section">
                          
                            <h3>Add to Your Calendar & RSVP</h3>
                            <p><strong>Look for the calendar invitation buttons at the top of this email:</strong></p>
                            <p>• Gmail/Google Calendar: "Yes" / "No" / "Maybe" buttons</p>
                            <p>• Outlook: "Accept" / "Tentative" / "Decline" buttons</p>
                            <p>• Apple Mail: "Add to Calendar" option</p>
                            <p style="margin-top: 16px; padding-top: 16px; border-top: 1px solid rgba(255,255,255,0.3);">
                                <strong>Your response will automatically notify ${organizer.name}</strong><br/>
                                When you click Yes or No in your calendar app, the organizer will be notified instantly.
                            </p>
                        </div>
                    </div>
                    
                    <div class="footer">
                        <p><strong>${dealerName} - Appointment System</strong></p>
                        <p>Questions? Contact ${organizer.email}</p>
                        <p style="margin-top: 12px; color: #9ca3af; font-size: 11px;">
                            This is an automated calendar invitation. Your RSVP via your calendar app will notify the organizer.
                        </p>
                    </div>
                </div>
            </body>
            </html>
        `;

        const text = `
You're Invited!

${organizer.name} has invited you to: ${appointment.title}

${appointmentEmailIntro(appointment.type, startDate, String(appointment.salesperson?.name || '').trim().split(/\s+/)[0])}

When: ${startDate} - ${endDate}
${appointment.location && !isRemoteAppointmentType(appointment.type) ? `Where: ${appointment.location}` : ''}
${appointment.meetingLink && !appointmentHidesMeetingLink(appointment.type) ? `Meeting Link: ${appointment.meetingLink}` : ''}
Type: ${appointmentTypeLabel(appointment.type)}
Organizer: ${organizer.name} (${organizer.email})

CALENDAR ATTACHMENT INCLUDED
============================
This email includes a calendar file (.ics) that you can add to Google Calendar, Outlook, Apple Calendar, or any calendar app.

ADD TO YOUR CALENDAR & RSVP:
Most email clients will show calendar invitation buttons at the top of this email:
- Gmail/Google Calendar: Click "Yes" / "No" / "Maybe"
- Outlook: Click "Accept" / "Tentative" / "Decline"  
- Apple Mail: Look for "Add to Calendar" option

YOUR RESPONSE WILL AUTOMATICALLY NOTIFY THE ORGANIZER
When you click Yes or No in your calendar app, ${organizer.name} will be notified instantly.

---
${dealerName} - Appointment System
Questions? Contact ${organizer.email}
        `;

        await this.sendEmail({
            to: guestEmail,
            subject: `Invitation: ${appointment.title}`,
            text,
            html,
            icalEvent: icsCalendar,
            organizationId
        });

        console.log(`Sent invitation with ICS attachment to ${guestEmail}`);
    }

    /**
     * Send appointment update notification with updated ICS
     */
    async sendAppointmentUpdate(
        appointment: IAppointment,
        organizer: IEmailOrganizer,
        guestEmail: string,
        organizationId?: string
    ): Promise<void> {
        await this.assertAppointmentRecipientAllowed(appointment, guestEmail, organizationId, 'appointment_update');
        const startDate = new Date(appointment.startTime).toLocaleString('en-US', {
            weekday: 'long',
            year: 'numeric',
            month: 'long',
            day: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
            timeZone: CALENDAR_TZ
        });

        const dealerName = await this.resolveDealerName(organizationId);

        // Generate updated ICS file (same UID, incremented sequence)
        const icsCalendar = this.generateICS(appointment, organizer, guestEmail, 'REQUEST', dealerName);

        const html = `
            <!DOCTYPE html>
            <html>
            <head>
                <style>
                    body { 
                        font-family: Arial, sans-serif; 
                        line-height: 1.6; 
                        color: #333; 
                        background-color: #f4f4f4;
                        margin: 0;
                        padding: 0;
                    }
                    .container { 
                        max-width: 600px; 
                        margin: 20px auto; 
                        background: white;
                        border-radius: 8px;
                        overflow: hidden;
                        box-shadow: 0 2px 4px rgba(0,0,0,0.1);
                    }
                    .header { 
                        background: #f59e0b; 
                        color: white; 
                        padding: 30px 20px; 
                        text-align: center;
                    }
                    .header h1 {
                        margin: 0;
                        font-size: 24px;
                    }
                    .content { 
                        padding: 30px; 
                    }
                    .details {
                        background: #fef3c7;
                        border-left: 4px solid #f59e0b;
                        padding: 16px;
                        margin: 20px 0;
                        border-radius: 4px;
                    }
                    .info-box {
                        background: #dbeafe;
                        border-left: 4px solid #3b82f6;
                        padding: 12px 16px;
                        margin: 20px 0;
                        border-radius: 4px;
                    }
                    .footer { 
                        text-align: center; 
                        color: #6b7280; 
                        font-size: 12px; 
                        padding: 20px;
                        background: #f9fafb;
                        border-top: 1px solid #e5e7eb;
                    }
                </style>
            </head>
            <body>
                <div class="container">
                    <div class="header">
                        <h1>Appointment Updated</h1>
                    </div>
                    
                    <div class="content">
                        <p style="font-size: 16px;">Hello,</p>
                        <p style="font-size: 16px;">The appointment "<strong>${appointment.title}</strong>" has been updated by ${organizer.name}.</p>
                        <p style="font-size: 16px;">${appointmentEmailIntro(appointment.type, startDate, String(appointment.salesperson?.name || '').trim().split(/\s+/)[0])}</p>
                        
                        <div class="details">
                            <p style="margin: 0;"><strong>Updated Details:</strong></p>
                            <p style="margin: 8px 0 0 0;">Type: ${appointmentTypeLabel(appointment.type)}</p>
                            <p style="margin: 8px 0 0 0;">${startDate}</p>
                            ${appointment.location && !isRemoteAppointmentType(appointment.type) ? `<p style="margin: 4px 0 0 0;">${appointment.location}</p>` : ''}
                            ${appointment.meetingLink && !appointmentHidesMeetingLink(appointment.type) ? `<p style="margin: 4px 0 0 0;"><a href="${appointment.meetingLink}">${appointment.meetingLink}</a></p>` : ''}
                        </div>

                        <div class="info-box">
                            <p><strong>Your calendar has been automatically updated</strong></p>
                            <p style="margin-top: 8px;">This email includes an updated calendar attachment. Your calendar app should automatically update the event details.</p>
                        </div>
                    </div>
                    
                    <div class="footer">
                        <p><strong>${dealerName} - Appointment System</strong></p>
                        <p>Questions? Contact ${organizer.email}</p>
                    </div>
                </div>
            </body>
            </html>
        `;

        const text = `
Appointment Updated

The appointment "${appointment.title}" has been updated by ${organizer.name}.

${appointmentEmailIntro(appointment.type, startDate, String(appointment.salesperson?.name || '').trim().split(/\s+/)[0])}

Updated Details:
Type: ${appointmentTypeLabel(appointment.type)}
When: ${startDate}
${appointment.location && !isRemoteAppointmentType(appointment.type) ? `Where: ${appointment.location}` : ''}
${appointment.meetingLink && !appointmentHidesMeetingLink(appointment.type) ? `Meeting Link: ${appointment.meetingLink}` : ''}

This email includes an updated calendar attachment.
Your calendar should automatically update the event details.

Questions? Contact ${organizer.email}
        `;

        await this.sendEmail({
            to: guestEmail,
            subject: `Updated: ${appointment.title}`,
            text,
            html,
            icalEvent: icsCalendar,
            organizationId
        });

        console.log(`Sent update with ICS attachment to ${guestEmail}`);
    }

    /**
     * Send appointment cancellation notification with CANCEL ICS
     */
    async sendAppointmentCancellation(
        appointment: IAppointment,
        organizer: IEmailOrganizer,
        guestEmail: string,
        organizationId?: string
    ): Promise<void> {
        await this.assertAppointmentRecipientAllowed(appointment, guestEmail, organizationId, 'appointment_cancellation');
        const dealerName = await this.resolveDealerName(organizationId);

        // Generate cancellation ICS file
        const icsCalendar = this.generateICS(appointment, organizer, guestEmail, 'CANCEL', dealerName);

        const html = `
            <!DOCTYPE html>
            <html>
            <head>
                <style>
                    body { 
                        font-family: Arial, sans-serif; 
                        line-height: 1.6; 
                        color: #333; 
                        background-color: #f4f4f4;
                        margin: 0;
                        padding: 0;
                    }
                    .container { 
                        max-width: 600px; 
                        margin: 20px auto; 
                        background: white;
                        border-radius: 8px;
                        overflow: hidden;
                        box-shadow: 0 2px 4px rgba(0,0,0,0.1);
                    }
                    .header { 
                        background: #ef4444; 
                        color: white; 
                        padding: 30px 20px; 
                        text-align: center;
                    }
                    .header h1 {
                        margin: 0;
                        font-size: 24px;
                    }
                    .content { 
                        padding: 30px; 
                    }
                    .info-box {
                        background: #fee2e2;
                        border-left: 4px solid #ef4444;
                        padding: 12px 16px;
                        margin: 20px 0;
                        border-radius: 4px;
                    }
                    .footer { 
                        text-align: center; 
                        color: #6b7280; 
                        font-size: 12px; 
                        padding: 20px;
                        background: #f9fafb;
                        border-top: 1px solid #e5e7eb;
                    }
                </style>
            </head>
            <body>
                <div class="container">
                    <div class="header">
                        <h1>Appointment Cancelled</h1>
                    </div>
                    
                    <div class="content">
                        <p style="font-size: 16px;">Hello,</p>
                        <p style="font-size: 16px;">The appointment "<strong>${appointment.title}</strong>" has been cancelled by the organizer.</p>
                        
                        <div class="info-box">
                            <p><strong>This event has been removed from your calendar</strong></p>
                            <p style="margin-top: 8px;">Your calendar app should automatically remove or mark this event as cancelled.</p>
                        </div>

                        <p style="margin-top: 20px; color: #6b7280;">We apologize for any inconvenience.</p>
                    </div>
                    
                    <div class="footer">
                        <p><strong>${dealerName} - Appointment System</strong></p>
                        <p>Questions? Contact ${organizer.email}</p>
                    </div>
                </div>
            </body>
            </html>
        `;

        const text = `
Appointment Cancelled

The appointment "${appointment.title}" has been cancelled by the organizer.

This event has been removed from your calendar.
Your calendar app should automatically remove or mark this event as cancelled.

We apologize for any inconvenience.

Questions? Contact ${organizer.email}
        `;

        await this.sendEmail({
            to: guestEmail,
            subject: `Cancelled: ${appointment.title}`,
            text,
            html,
            icalEvent: icsCalendar,
            organizationId
        });

        console.log(`Sent cancellation with ICS attachment to ${guestEmail}`);
    }

    /**
     * Send appointment reminder
     */
    async sendAppointmentReminder(
        appointment: IAppointment,
        recipientEmail: string,
        recipientName: string,
        organizationId?: string
    ): Promise<void> {
        await this.assertAppointmentRecipientAllowed(appointment, recipientEmail, organizationId, 'appointment_reminder');
        const startDate = new Date(appointment.startTime).toLocaleString('en-US', {
            weekday: 'long',
            year: 'numeric',
            month: 'long',
            day: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
            timeZone: CALENDAR_TZ
        });

        const dealerName = await this.resolveDealerName(organizationId);

        const html = `
            <!DOCTYPE html>
            <html>
            <head>
                <style>
                    body {
                        font-family: Arial, sans-serif;
                        line-height: 1.6;
                        color: #333;
                        background-color: #f4f4f4;
                        margin: 0;
                        padding: 0;
                    }
                    .container {
                        max-width: 600px;
                        margin: 20px auto;
                        background: white;
                        border-radius: 8px;
                        overflow: hidden;
                        box-shadow: 0 2px 4px rgba(0,0,0,0.1);
                    }
                    .header {
                        background: #8b5cf6;
                        color: white; 
                        padding: 30px 20px; 
                        text-align: center;
                    }
                    .header h1 {
                        margin: 0;
                        font-size: 24px;
                    }
                    .content { 
                        padding: 30px; 
                    }
                    .details {
                        background: #f3e8ff;
                        border-left: 4px solid #8b5cf6;
                        padding: 16px;
                        margin: 20px 0;
                        border-radius: 4px;
                    }
                    .footer { 
                        text-align: center; 
                        color: #6b7280; 
                        font-size: 12px; 
                        padding: 20px;
                        background: #f9fafb;
                        border-top: 1px solid #e5e7eb;
                    }
                </style>
            </head>
            <body>
                <div class="container">
                    <div class="header">
                        <h1>Appointment Reminder</h1>
                    </div>
                    
                    <div class="content">
                        <p style="font-size: 16px;">Hi ${recipientName},</p>
                        <p style="font-size: 16px;">${appointmentEmailIntro(appointment.type, startDate, String(appointment.salesperson?.name || '').trim().split(/\s+/)[0])}</p>
                        
                        <div class="details">
                            <p style="margin: 0; font-weight: bold; font-size: 18px;">${appointment.title}</p>
                            <p style="margin: 8px 0 0 0;">Type: ${appointmentTypeLabel(appointment.type)}</p>
                            <p style="margin: 12px 0 0 0;">${startDate}</p>
                            ${appointment.location && !isRemoteAppointmentType(appointment.type) ? `<p style="margin: 4px 0 0 0;">${appointment.location}</p>` : ''}
                            ${appointment.meetingLink && appointment.type === 'video' ? `<p style="margin: 4px 0 0 0;"><a href="${appointment.meetingLink}" style="color: #8b5cf6;">Join Meeting</a></p>` : ''}
                        </div>

                        <p style="margin-top: 20px;">${isRemoteAppointmentType(appointment.type) ? 'Thank you.' : 'See you there!'}</p>
                    </div>
                    
                    <div class="footer">
                        <p><strong>${dealerName} - Appointment System</strong></p>
                    </div>
                </div>
            </body>
            </html>
        `;

        const text = `
Appointment Reminder

Hi ${recipientName},

${appointmentEmailIntro(appointment.type, startDate, String(appointment.salesperson?.name || '').trim().split(/\s+/)[0])}

${appointment.title}
Type: ${appointmentTypeLabel(appointment.type)}
When: ${startDate}
${appointment.location && !isRemoteAppointmentType(appointment.type) ? `Where: ${appointment.location}` : ''}
${appointment.meetingLink && appointment.type === 'video' ? `Meeting Link: ${appointment.meetingLink}` : ''}

${isRemoteAppointmentType(appointment.type) ? 'Thank you.' : 'See you there!'}
        `;

        await this.sendEmail({
            to: recipientEmail,
            subject: `Reminder: ${appointment.title}`,
            text,
            html,
            organizationId
        });
    }

    async sendReviewRequestEmail(appointment: any): Promise<boolean> {
        const email = appointment.customerBooking?.email;
        if (!email) return false;
        if (appointmentMessagesOff(appointment)) return false;

        const phone = appointment.customerBooking?.phone;
        await assertContactAllowed(
            { organizationId: appointment.organizationId, email, phone, leadId: appointment.leadId },
            { channel: 'email', purpose: 'review_request', actor: { kind: 'system', userId: 'system', name: null } },
        );
        if (phone && isDemoPhone(phone)) return true;

        const orgId = appointment.organizationId;
        if (await isEmailOptedOut(orgId, email)) return false;

        const firstName = appointment.customerBooking?.firstName?.trim() || 'there';

        const vehicle = appointment.vehicleId
            ? await Vehicle.findById(appointment.vehicleId).select('images dealerCity').lean().catch(() => null)
            : null;

        const [dealerName, reviewLink] = await Promise.all([
            this.resolveDealerName(orgId, 'Suprah.AI'),
            resolveReviewLink(orgId, (vehicle as any)?.dealerCity || null),
        ]);

        const vehicleImages = Array.isArray((vehicle as any)?.images) ? (vehicle as any).images : [];
        const imageUrl = vehicleImages.find((url: string) => /^https?:\/\//i.test(url || '')) || null;

        const unsubscribeToken = jwt.sign(
            { organizationId: String(orgId), email, purpose: 'review_request_unsubscribe' },
            config.jwt.emailOptOutSecret,
            { expiresIn: '1y' },
        );
        const unsubscribeUrl = `${config.backendUrl}/api/email/unsubscribe?token=${encodeURIComponent(unsubscribeToken)}`;

        const { createFeedbackRequest, discardFeedbackRequest } = await import('./customerFeedback.service');
        const feedback = await createFeedbackRequest({
            organizationId: String(orgId),
            leadId: appointment.leadId,
            appointmentId: appointment._id,
            channel: 'email',
            source: 'appointment',
            name: [appointment.customerBooking?.firstName, appointment.customerBooking?.lastName].filter(Boolean).join(' '),
            phone: phone || '',
            email,
            reviewLink,
        }).catch((err) => {
            logger.warn({ err }, '[ReviewRequestEmail] Feedback link was not created');
            return null;
        });
        const feedbackUrl = feedback?.url || null;

        const subject = `How was your visit to ${dealerName}?`;

        const html = `
            <!DOCTYPE html>
            <html>
            <head>
                <style>
                    body {
                        font-family: Arial, sans-serif;
                        line-height: 1.6;
                        color: #333;
                        background-color: #f4f4f4;
                        margin: 0;
                        padding: 0;
                    }
                    .container {
                        max-width: 600px;
                        margin: 20px auto;
                        background: white;
                        border-radius: 8px;
                        overflow: hidden;
                        box-shadow: 0 2px 4px rgba(0,0,0,0.1);
                    }
                    .vehicle-photo {
                        width: 100%;
                        max-height: 280px;
                        object-fit: cover;
                        display: block;
                    }
                    .header {
                        background: #00b262;
                        color: white;
                        padding: 30px 20px;
                        text-align: center;
                    }
                    .header h1 {
                        margin: 0;
                        font-size: 24px;
                    }
                    .content {
                        padding: 30px;
                    }
                    .cta {
                        display: inline-block;
                        margin-top: 16px;
                        padding: 12px 28px;
                        background: #00b262;
                        color: white;
                        text-decoration: none;
                        border-radius: 6px;
                        font-weight: bold;
                    }
                    .footer {
                        text-align: center;
                        color: #6b7280;
                        font-size: 12px;
                        padding: 20px;
                        background: #f9fafb;
                        border-top: 1px solid #e5e7eb;
                    }
                    .footer a {
                        color: #9ca3af;
                    }
                </style>
            </head>
            <body>
                <div class="container">
                    ${imageUrl ? `<img src="${imageUrl}" alt="" class="vehicle-photo" />` : ''}
                    <div class="header">
                        <h1>Thanks for choosing ${dealerName}!</h1>
                    </div>

                    <div class="content">
                        <p style="font-size: 16px;">Hi ${firstName},</p>
                        ${feedbackUrl
                            ? `<p style="font-size: 16px;">We'd really appreciate it if you could take a minute to tell us how we did.</p>
                               <div style="text-align: center;">
                                   <a href="${feedbackUrl}" class="cta">Rate your visit</a>
                               </div>
                               ${reviewLink ? `<p style="font-size: 14px; text-align: center;">Or <a href="${reviewLink}">leave us a public review</a>.</p>` : ''}`
                            : reviewLink
                            ? `<p style="font-size: 16px;">We'd really appreciate it if you could take a minute to share your experience.</p>
                               <div style="text-align: center;">
                                   <a href="${reviewLink}" class="cta">Leave a review</a>
                               </div>`
                            : `<p style="font-size: 16px;">We'd love to hear how it went — just reply to this email and let us know.</p>`
                        }
                    </div>

                    <div class="footer">
                        <p><strong>${dealerName}</strong></p>
                        <p><a href="${unsubscribeUrl}">Unsubscribe from review request emails</a></p>
                    </div>
                </div>
            </body>
            </html>
        `;

        const text = `
Hi ${firstName},

Thanks for choosing ${dealerName}!
${feedbackUrl
    ? `Tell us how we did: ${feedbackUrl}${reviewLink ? `\nOr leave us a public review: ${reviewLink}` : ''}`
    : reviewLink
    ? `We'd really appreciate a quick review: ${reviewLink}`
    : `We'd love to hear how it went — just reply to this email and let us know.`}

${dealerName}

Unsubscribe from review request emails: ${unsubscribeUrl}
        `;

        try {
            await this.sendEmail({ to: email, subject, text, html, organizationId: orgId });
        } catch (err) {
            await discardFeedbackRequest(feedback?.id);
            throw err;
        }
        return true;
    }

    async renderCampaignEmail(opts: CampaignEmailInput, mode: 'send' | 'preview' = 'send'): Promise<RenderedCampaignEmail> {
        const { to, organizationId } = opts;
        const mailingAddress = await this.resolveMailingAddress(organizationId);
        if (!mailingAddress && mode === 'send') {
            throw new ApiError(500, 'A verified business mailing address is required before sending email campaigns. Add one in Settings.');
        }

        const firstName = resolveCampaignGreetingName(opts);
        const firstNameHtmlSafe = escapeHtml(firstName);
        const interpolate = (text: string) => text.replace(/\{firstName\}/gi, firstName);
        const interpolateHtml = (text: string) => text.replace(/\{firstName\}/gi, firstNameHtmlSafe);

        const dealerName = await this.resolveDealerName(organizationId, 'Suprah.AI');
        const dealerNameHtmlSafe = escapeHtml(dealerName);
        const subject = interpolate(opts.subject);
        const greeting = interpolate(opts.greetingText);
        const body = interpolate(opts.bodyText);
        const signOff = interpolate(opts.signOffText || '');
        const greetingHtml = interpolateHtml(opts.greetingText);
        const bodyTextHtml = interpolateHtml(opts.bodyText);
        const bodyHtml = opts.bodyHtml ? withImageAltText(interpolateHtml(opts.bodyHtml), `Image from ${dealerNameHtmlSafe}`) : undefined;
        const signOffHtml = interpolateHtml(opts.signOffText || '');

        let unsubscribeUrl = '#';
        if (mode === 'send') {
            const unsubscribeToken = jwt.sign(
                { organizationId: String(organizationId), email: to, purpose: 'automated_email_unsubscribe' },
                config.jwt.emailOptOutSecret,
                { expiresIn: '1y' },
            );
            unsubscribeUrl = `${config.backendUrl}/api/email/unsubscribe?token=${encodeURIComponent(unsubscribeToken)}`;
        }
        const footerAddress = mailingAddress ? escapeHtml(mailingAddress) : '[Add your business mailing address in Settings]';

        const html = `
            <!DOCTYPE html>
            <html>
            <head></head>
            <body style="font-family: Arial, sans-serif; line-height: 1.6; color: #333333; background-color: #f4f4f4; margin: 0; padding: 0;">
                <div style="max-width: 600px; margin: 20px auto; background: #ffffff; border-radius: 8px; overflow: hidden; box-shadow: 0 2px 4px rgba(0,0,0,0.1);">
                    ${opts.bannerImageUrl ? `<img src="${opts.bannerImageUrl}" alt="${dealerNameHtmlSafe}" style="width: 100%; max-height: 320px; object-fit: cover; display: block;" />` : ''}
                    <div style="padding: 30px;">
                        <p style="font-size: 16px; margin: 0 0 16px 0;">${greetingHtml}</p>
                        ${bodyHtml ? `<div style="font-size: 15px;">${bodyHtml}</div>` : `<p style="font-size: 15px; white-space: pre-line; margin: 0;">${bodyTextHtml}</p>`}
                        ${signOffHtml ? `<p style="font-size: 15px; margin: 16px 0 0 0;">${signOffHtml}</p>` : ''}
                    </div>
                    <div style="text-align: center; color: #6b7280; font-size: 12px; padding: 20px; background: #f9fafb; border-top: 1px solid #e5e7eb;">
                        <p style="margin: 0 0 4px 0;"><strong>${dealerNameHtmlSafe}</strong></p>
                        <p style="margin: 0 0 8px 0;">${footerAddress}</p>
                        <p style="margin: 0;"><a href="${unsubscribeUrl}" style="color: #9ca3af;">Unsubscribe from automated emails</a></p>
                    </div>
                </div>
            </body>
            </html>
        `;

        const text = `
${greeting}

${body}

${signOff}

${dealerName}
${mailingAddress}

Unsubscribe from automated emails: ${unsubscribeUrl}
        `;

        const headers: Record<string, string> = {};
        if (mode === 'send' && /^https:\/\//i.test(unsubscribeUrl)) {
            headers['List-Unsubscribe'] = `<${unsubscribeUrl}>`;
            headers['List-Unsubscribe-Post'] = 'List-Unsubscribe=One-Click';
        }

        return {
            subject,
            html,
            text,
            headers,
            greetingName: firstName,
            imageCount: (html.match(/<img\b/gi) || []).length,
            missingMailingAddress: !mailingAddress,
        };
    }

    async sendCampaignEmail(opts: CampaignEmailInput): Promise<boolean> {
        const { to, organizationId } = opts;
        if (!to) return false;
        await assertContactAllowed(
            { organizationId, email: to, phone: opts.phone, leadId: opts.leadId },
            { channel: 'email', purpose: 'email_campaign', actor: { kind: 'system', userId: 'system', name: null } },
        );
        if (opts.phone && isDemoPhone(opts.phone)) return true;
        if (await isEmailOptedOut(organizationId, to)) return false;

        const rendered = await this.renderCampaignEmail(opts, 'send');
        logger.info(
            { organizationId, imageCount: rendered.imageCount, listUnsubscribe: Boolean(rendered.headers['List-Unsubscribe']) },
            '[EmailService] Campaign email rendered',
        );

        await this.sendEmail({
            to,
            subject: rendered.subject,
            text: rendered.text,
            html: rendered.html,
            organizationId,
            ...(Object.keys(rendered.headers).length ? { headers: rendered.headers } : {}),
        });
        return true;
    }

    async sendPriceDropEmail(opts: {
        lead: any;
        vehicle: any;
        previousPrice: number;
        newPrice: number;
    }): Promise<boolean> {
        const { lead, vehicle, previousPrice, newPrice } = opts;
        const email = lead.email;
        if (!email) return false;

        const orgId = vehicle.organizationId;
        await assertContactAllowed(
            { organizationId: orgId, email, phone: lead.phone, leadId: lead._id, customerId: lead.customerId },
            { channel: 'email', purpose: 'price_drop', actor: { kind: 'system', userId: 'system', name: null } },
        );
        if (lead.phone && isDemoPhone(lead.phone)) return true;

        if (await isEmailOptedOut(orgId, email)) return false;

        const firstName = String(lead.firstName || '').trim() || 'there';
        const vehicleLabel = [vehicle.year, vehicle.make, vehicle.modelName, vehicle.trim]
            .filter(Boolean)
            .join(' ');

        const dealerName = await this.resolveDealerName(orgId, 'Suprah.AI');

        const vehicleImages = Array.isArray(vehicle.images) ? vehicle.images : [];
        const imageUrl = vehicleImages.find((url: string) => /^https?:\/\//i.test(url || '')) || null;
        const vehicleUrl = `${config.frontendUrl}/vehicle/${vehicle._id}`;

        const unsubscribeToken = jwt.sign(
            { organizationId: String(orgId), email, purpose: 'automated_email_unsubscribe' },
            config.jwt.emailOptOutSecret,
            { expiresIn: '1y' },
        );
        const unsubscribeUrl = `${config.backendUrl}/api/email/unsubscribe?token=${encodeURIComponent(unsubscribeToken)}`;

        const formatPrice = (value: number) => `$${Math.round(value).toLocaleString('en-US')}`;

        const subject = `Price Drop: ${vehicleLabel} is now ${formatPrice(newPrice)}`;

        const html = `
            <!DOCTYPE html>
            <html>
            <head>
                <style>
                    body {
                        font-family: Arial, sans-serif;
                        line-height: 1.6;
                        color: #333;
                        background-color: #f4f4f4;
                        margin: 0;
                        padding: 0;
                    }
                    .container {
                        max-width: 600px;
                        margin: 20px auto;
                        background: white;
                        border-radius: 8px;
                        overflow: hidden;
                        box-shadow: 0 2px 4px rgba(0,0,0,0.1);
                    }
                    .vehicle-photo {
                        width: 100%;
                        max-height: 280px;
                        object-fit: cover;
                        display: block;
                    }
                    .header {
                        background: #dc2626;
                        color: white;
                        padding: 30px 20px;
                        text-align: center;
                    }
                    .header h1 {
                        margin: 0;
                        font-size: 24px;
                    }
                    .content {
                        padding: 30px;
                        text-align: center;
                    }
                    .price-row {
                        margin: 16px 0;
                    }
                    .previous-price {
                        text-decoration: line-through;
                        color: #9ca3af;
                        font-size: 18px;
                        margin-right: 10px;
                    }
                    .new-price {
                        color: #dc2626;
                        font-size: 28px;
                        font-weight: bold;
                    }
                    .cta {
                        display: inline-block;
                        margin-top: 16px;
                        padding: 12px 28px;
                        background: #dc2626;
                        color: white;
                        text-decoration: none;
                        border-radius: 6px;
                        font-weight: bold;
                    }
                    .footer {
                        text-align: center;
                        color: #6b7280;
                        font-size: 12px;
                        padding: 20px;
                        background: #f9fafb;
                        border-top: 1px solid #e5e7eb;
                    }
                    .footer a {
                        color: #9ca3af;
                    }
                </style>
            </head>
            <body>
                <div class="container">
                    ${imageUrl ? `<img src="${imageUrl}" alt="" class="vehicle-photo" />` : ''}
                    <div class="header">
                        <h1>Price Drop Alert!</h1>
                    </div>

                    <div class="content">
                        <p style="font-size: 16px;">Hi ${firstName},</p>
                        <p style="font-size: 16px;">Good news — the ${vehicleLabel} you asked about just got a price cut.</p>
                        <div class="price-row">
                            <span class="previous-price">${formatPrice(previousPrice)}</span>
                            <span class="new-price">${formatPrice(newPrice)}</span>
                        </div>
                        <div>
                            <a href="${vehicleUrl}" class="cta">View this vehicle</a>
                        </div>
                    </div>

                    <div class="footer">
                        <p><strong>${dealerName}</strong></p>
                        <p><a href="${unsubscribeUrl}">Unsubscribe from automated emails</a></p>
                    </div>
                </div>
            </body>
            </html>
        `;

        const text = `
Hi ${firstName},

Good news — the ${vehicleLabel} you asked about just got a price cut.
Was ${formatPrice(previousPrice)}, now ${formatPrice(newPrice)}.

View it here: ${vehicleUrl}

${dealerName}

Unsubscribe from automated emails: ${unsubscribeUrl}
        `;

        await this.sendEmail({ to: email, subject, text, html, organizationId: orgId });
        return true;
    }

    /**
     * Send CRM password reset OTP email
     */
    async sendCrmPasswordResetEmail(to: string, fullName: string, otp: string, organizationId?: string): Promise<void> {
        const dealerName = await this.resolveDealerName(organizationId);
        const html = `
            <!DOCTYPE html>
            <html>
            <head>
                <style>
                    body { font-family: Arial, sans-serif; background-color: #f4f4f4; margin: 0; padding: 0; color: #333; }
                    .container { max-width: 480px; margin: 32px auto; background: white; border-radius: 12px; overflow: hidden; box-shadow: 0 2px 8px rgba(0,0,0,0.08); }
                    .header { background: #10b981; padding: 32px 24px; text-align: center; }
                    .header h1 { margin: 0; color: white; font-size: 22px; font-weight: 700; }
                    .header p { margin: 8px 0 0 0; color: rgba(255,255,255,0.85); font-size: 13px; }
                    .content { padding: 32px 24px; }
                    .otp-box { background: #f0fdf4; border: 2px dashed #10b981; border-radius: 12px; text-align: center; padding: 24px; margin: 24px 0; }
                    .otp-code { font-size: 40px; font-weight: 800; letter-spacing: 10px; color: #059669; font-family: monospace; }
                    .otp-note { font-size: 12px; color: #6b7280; margin-top: 10px; }
                    .warning { background: #fef3c7; border-left: 4px solid #f59e0b; padding: 12px 16px; border-radius: 4px; font-size: 13px; color: #92400e; margin-top: 20px; }
                    .footer { text-align: center; font-size: 11px; color: #9ca3af; padding: 20px 24px; background: #f9fafb; border-top: 1px solid #e5e7eb; }
                </style>
            </head>
            <body>
                <div class="container">
                    <div class="header">
                        <h1>Password Reset</h1>
                        <p>${dealerName} CRM System</p>
                    </div>
                    <div class="content">
                        <p style="font-size:15px;">Hi <strong>${fullName}</strong>,</p>
                        <p style="font-size:14px; color:#4b5563;">We received a request to reset your CRM account password. Use the code below to continue:</p>
                        <div class="otp-box">
                            <div class="otp-code">${otp}</div>
                            <div class="otp-note">This code expires in <strong>15 minutes</strong></div>
                        </div>
                        <div class="warning">
                            If you did not request a password reset, you can safely ignore this email. Your password will not be changed.
                        </div>
                    </div>
                    <div class="footer">
                        <p><strong>${dealerName} CRM</strong> &middot; Do not share this code with anyone</p>
                    </div>
                </div>
            </body>
            </html>
        `;

        await this.sendEmail({
            to,
            subject: `Your CRM Password Reset Code: ${otp}`,
            text: `Hi ${fullName},\n\nYour CRM password reset code is: ${otp}\n\nThis code expires in 15 minutes.\n\nIf you did not request this, ignore this email.\n\n— ${dealerName} CRM`,
            html,
            organizationId,
            ...(String(to).trim().toLowerCase() === 'jason+demo@suprahai.com' ? { purpose: 'demo_password_reset' } : {}),
        });
    }
}

// Export as singleton instance to maintain compatibility with existing code
const emailService = new EmailService();

export default {
    sendEmail: emailService.sendEmail.bind(emailService),
    sendAppointmentInvitation: emailService.sendAppointmentInvitation.bind(emailService),
    sendAppointmentUpdate: emailService.sendAppointmentUpdate.bind(emailService),
    sendAppointmentCancellation: emailService.sendAppointmentCancellation.bind(emailService),
    sendAppointmentReminder: emailService.sendAppointmentReminder.bind(emailService),
    sendReviewRequestEmail: emailService.sendReviewRequestEmail.bind(emailService),
    sendPriceDropEmail: emailService.sendPriceDropEmail.bind(emailService),
    sendCampaignEmail: emailService.sendCampaignEmail.bind(emailService),
    renderCampaignEmail: emailService.renderCampaignEmail.bind(emailService),
    sendCrmPasswordResetEmail: emailService.sendCrmPasswordResetEmail.bind(emailService),
};