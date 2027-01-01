/**
 * Employee Documents — mounted at /api/crm/hr/documents.
 * Must stay ABOVE "/crm" so crm.route does not swallow these paths.
 */
import express from 'express';
import multer from 'multer';
import crmAuth from '../middleware/crmAuth.middleware';
import { ApiError } from '../utils/ApiError';
import * as c from '../controllers/employeeDocuments.controller';

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    if (file.mimetype === 'application/pdf' || file.originalname.toLowerCase().endsWith('.pdf')) cb(null, true);
    else cb(new ApiError(400, 'Upload a PDF template.') as any);
  },
});

const licenseUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024, files: 1 },
});

const router = express.Router();
router.use(crmAuth());

router.get('/templates', c.listTemplates);
router.post('/templates', upload.single('file'), c.createTemplate);
router.post('/templates/seed-defaults', c.seedDefaults);
router.patch('/templates/:id', c.updateTemplate);
router.delete('/templates/:id', c.deleteTemplate);
router.get('/templates/:id/pdf', c.streamTemplatePdf);
router.get('/templates/:id/pages/:page', c.streamTemplatePagePdf);
router.get('/approving-managers', c.listApprovingManagers);
router.get('/employer-settings', c.getEmployerSettings);
router.put('/employer-settings', c.saveEmployerSettings);

router.get('/assignments', c.listAssignments);
router.post('/assignments', c.createAssignments);
router.get('/my', c.listMine);
router.get('/employee-files/:employeeId', c.getEmployeeFile);
router.get('/assignments/:id', c.getAssignment);
router.patch('/assignments/:id/access', c.updateAssignmentAccess);
router.patch('/assignments/:id/draft', c.saveDraft);
router.post('/assignments/:id/submit', c.submitAssignment);
router.post('/assignments/:id/countersign', c.countersignAssignment);
router.post('/assignments/:id/approve', c.approveAssignment);
router.get('/assignments/:id/i9-section2', c.getI9Section2);
router.post('/assignments/:id/i9-section2', c.completeI9Section2);
router.patch('/assignments/:id/approving-manager', c.updateApprovingManager);
router.post('/assignments/:id/manager-approval-sms', c.resendManagerApprovalSms);
router.post('/assignments/:id/license', licenseUpload.single('licenseImage'), c.saveAssignmentLicense);
router.get('/assignments/:id/license', c.getEmployeeLicense);
router.get('/assignments/:id/license-image', c.streamEmployeeLicenseImage);
router.post('/assignments/:id/void', c.voidAssignment);
router.post('/assignments/:id/remind', c.remindAssignment);
router.post('/assignments/:id/send-sms', c.sendAssignmentSms);
router.post('/assignments/:id/send-email', c.sendAssignmentEmail);
router.get('/assignments/:id/signing-link', c.getSigningLink);
router.get('/assignments/:id/pdf', c.streamAssignmentPdf);

export default router;
