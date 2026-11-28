const path = require('path');
const dotenv = require('dotenv');
const nodemailer = require('nodemailer');

const RECIPIENT = 'lnnam.itwork@gmail.com';
const COOLDOWN_MS = 60 * 1000;
let lastRequestAt = 0;

async function sendTestEmail() {
    const port = process.env.SMTP_PORT ? Number(process.env.SMTP_PORT) : 587;
    if (!process.env.SMTP_USER || !process.env.SMTP_PASS) {
        throw new Error('SMTP_USER and SMTP_PASS must be configured.');
    }
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error('SMTP_PORT must be a valid port number.');
    }

    const transporter = nodemailer.createTransport({
        host: process.env.SMTP_HOST || 'smtp.gmail.com',
        port,
        secure: process.env.SMTP_SECURE === 'true',
        auth: {
            user: process.env.SMTP_USER,
            pass: process.env.SMTP_PASS
        },
        connectionTimeout: 20000,
        greetingTimeout: 20000,
        socketTimeout: 20000
    });

    try {
        const info = await transporter.sendMail({
            from: process.env.SMTP_FROM || process.env.SMTP_USER,
            to: RECIPIENT,
            replyTo: process.env.SMTP_USER,
            subject: 'Salon app SMTP test',
            text: 'This is a test message from the salon app SMTP configuration.'
        });
        if (info.accepted.length === 0 || info.rejected.length > 0) {
            throw new Error('SMTP server did not accept the recipient.');
        }
    } finally {
        transporter.close();
    }
}

function registerSmtpTestRoute(app) {
    app.get('/api/test-smtp', async (req, res) => {
        if (process.env.ENABLE_SMTP_TEST_ENDPOINT !== 'true') {
            return res.sendStatus(404);
        }
        const now = Date.now();
        if (now - lastRequestAt < COOLDOWN_MS) {
            return res.status(429).json({ message: 'Please wait one minute before testing again.' });
        }
        lastRequestAt = now;
        try {
            await sendTestEmail();
            return res.json({ message: `SMTP server accepted the test email for ${RECIPIENT}. Check the inbox and spam folder.` });
        } catch (error) {
            console.error('SMTP test failed:', error.message);
            return res.status(500).json({ message: 'SMTP test failed. Check the server logs.' });
        }
    });
}

module.exports = registerSmtpTestRoute;

if (require.main === module) {
    const result = dotenv.config({ path: path.join(__dirname, '.env'), quiet: true });
    if (result.error && result.error.code !== 'ENOENT') {
        console.error('Could not load .env:', result.error.message);
        process.exitCode = 1;
    } else {
        sendTestEmail()
            .then(() => console.log(`SMTP server accepted the test email for ${RECIPIENT}. Check the inbox and spam folder.`))
            .catch(error => {
                console.error('SMTP test failed:', error.message);
                process.exitCode = 1;
            });
    }
}
