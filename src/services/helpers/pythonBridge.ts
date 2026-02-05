import { spawn, ChildProcess } from 'child_process';
import path from 'path';
import logger from '../../utils/logger';

export interface PythonExecutionInput {
    context: any[];
    code: string;
    llmResponses?: string[];
    sessionId: string;
}

export interface PythonExecutionResult {
    success: boolean;
    answer: {
        content: string;
        ready: boolean;
    };
    llmRequests: Array<{ prompt: string }>;
    error?: {
        type: string;
        message: string;
        traceback: string;
    };
}

export class PythonBridge {
    private pythonPath: string;
    private scriptPath: string;
    private timeout: number;
    private maxBuffer: number;

    constructor(options: {
        timeout?: number;
        maxBuffer?: number;
    } = {}) {
        this.pythonPath = process.env.PYTHON_PATH || 'python3';
        this.scriptPath = path.join(__dirname, '../../../python/rlm_executor.py');
        this.timeout = options.timeout || 300000; // 5 minutes
        this.maxBuffer = options.maxBuffer || 10 * 1024 * 1024; // 10MB
    }

    async execute(input: PythonExecutionInput): Promise<PythonExecutionResult> {
        return new Promise((resolve, reject) => {
            const startTime = Date.now();

            logger.info('🐍 Spawning Python process', {
                sessionId: input.sessionId,
                contextSize: input.context.length,
                codeLength: input.code.length
            });

            // Spawn Python process
            const python: ChildProcess = spawn(this.pythonPath, [this.scriptPath], {
                stdio: ['pipe', 'pipe', 'pipe']
            });

            let stdout = '';
            let stderr = '';
            let killed = false;

            // Collect stdout
            python.stdout?.on('data', (data) => {
                stdout += data.toString();
            });

            // Collect stderr
            python.stderr?.on('data', (data) => {
                stderr += data.toString();
                logger.warn('Python stderr:', data.toString());
            });

            // Handle process completion
            python.on('close', (code) => {
                const duration = Date.now() - startTime;

                if (killed) {
                    reject(new Error(`Python execution timeout after ${this.timeout}ms`));
                    return;
                }

                if (code === 0) {
                    try {
                        const result = JSON.parse(stdout);
                        logger.info('✅ Python execution successful', {
                            duration,
                            answerReady: result.answer?.ready,
                            llmRequestCount: result.llmRequests?.length || 0
                        });
                        resolve(result);
                    } catch (error) {
                        logger.error('❌ Failed to parse Python output:', { stdout, stderr });
                        reject(new Error(`Invalid JSON output from Python: ${stdout}`));
                    }
                } else {
                    logger.error('❌ Python execution failed:', { code, stderr, duration });
                    reject(new Error(`Python process exited with code ${code}: ${stderr}`));
                }
            });

            // Handle errors
            python.on('error', (error) => {
                logger.error('❌ Python process error:', error);
                reject(error);
            });

            // Timeout handler
            const timeoutHandle = setTimeout(() => {
                if (!python.killed) {
                    killed = true;
                    python.kill('SIGTERM');

                    // Force kill after 5 seconds
                    setTimeout(() => {
                        if (!python.killed) {
                            python.kill('SIGKILL');
                        }
                    }, 5000);
                }
            }, this.timeout);

            // Cleanup timeout on completion
            python.on('close', () => {
                clearTimeout(timeoutHandle);
            });

            // Send input to Python
            const inputJson = JSON.stringify(input);
            python.stdin?.write(inputJson);
            python.stdin?.end();
        });
    }

    /**
     * Test if Python is available and working
     */
    async test(): Promise<boolean> {
        try {
            const result = await this.execute({
                context: [],
                code: 'answer["content"] = "test"; answer["ready"] = True',
                sessionId: 'test'
            });
            return result.success && result.answer.content === 'test';
        } catch (error) {
            logger.error('Python bridge test failed:', error);
            return false;
        }
    }
}
