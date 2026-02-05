import { Router } from "express";
import uploadRoutes from "./uploadRoutes";
import authRoutes from "./authRoutes";
import documentRoutes from "./documentRoutes";
import aiChatRoutes from "./aiChatRoutes";
import chatSessionRoutes from "./chatSessionRoutes";
import translationRoutes from "./translationRoutes";
import userRoutes from "./userRoutes";
import dashboardRoutes from "./dashboardRoutes";
import fileBrowserRoutes from "./fileBrowserRoutes";
import processingJobRoutes from "./processingJobRoutes";
import migrationRoutes from "./migrationRoutes";
import jobStatusRoutes from "./jobStatusRoutes";

const router = Router();

// Feature-specific routes
router.use('/upload', uploadRoutes);
router.use('/auth', authRoutes);
router.use('/documents', documentRoutes);
router.use('/ai-chat', aiChatRoutes);
router.use('/chat-sessions', chatSessionRoutes);
router.use('/translation', translationRoutes);
router.use('/users', userRoutes);
router.use('/dashboard', dashboardRoutes);
router.use('/files', fileBrowserRoutes);
router.use('/processing-jobs', processingJobRoutes);
router.use('/migration', migrationRoutes);
router.use('/jobs', jobStatusRoutes);

export default router; 