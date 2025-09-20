import { Router } from "express";
import uploadRoutes from "./uploadRoutes";
import authRoutes from "./authRoutes";
import documentRoutes from "./documentRoutes";
import aiChatRoutes from "./aiChatRoutes";
import chatSessionRoutes from "./chatSessionRoutes";
import translationRoutes from "./translationRoutes";
import userRoutes from "./userRoutes";
import dashboardRoutes from "./dashboardRoutes";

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

export default router; 