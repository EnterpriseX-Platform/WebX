import type { Core } from '@strapi/strapi';

/**
 * Plugins config
 * upload — เปิดการบีบอัด/ปรับขนาดภาพอัตโนมัติ (Image Optimization)
 *   • sizeOptimization: บีบอัดไฟล์ภาพให้เล็กลงอัตโนมัติ (sharp)
 *   • responsiveDimensions: สร้างภาพหลายขนาด (thumbnail/small/medium/large) ตาม breakpoints
 *   • autoOrientation: หมุนภาพตาม EXIF ให้ถูกทิศอัตโนมัติ
 *   → frontend เลือกใช้ขนาดที่เหมาะสม ลด LCP/แบนด์วิดท์ (ช่วยคะแนน Performance/Lighthouse)
 */
const config = ({ env }: Core.Config.Shared.ConfigParams): Core.Config.Plugin => ({
  upload: {
    config: {
      sizeOptimization: true,
      responsiveDimensions: true,
      autoOrientation: true,
      breakpoints: {
        xlarge: 1920,
        large: 1000,
        medium: 750,
        small: 500,
        xsmall: 64,
      },
    },
  },
  // อีเมล: ใช้ SMTP จริงผ่าน nodemailer (Auto Email, แจ้งเตือน admin)
  // ตั้งค่า SMTP_HOST/PORT/USER/PASS/FROM ใน .env ตอน production; ถ้าไม่ตั้ง ระบบจะ log แทน (ไม่ล้ม)
  email: {
    config: {
      provider: 'nodemailer',
      providerOptions: {
        host: env('SMTP_HOST', 'localhost'),
        port: env.int('SMTP_PORT', 587),
        secure: env.bool('SMTP_SECURE', false),
        auth: env('SMTP_USER') ? { user: env('SMTP_USER'), pass: env('SMTP_PASS') } : undefined,
        ignoreTLS: !env('SMTP_USER'),
        // The provider refuses a file or an address named in the content of a message (an attachment, or an html body, that is an object with
        // a `path` or an `href`): what the engine sends is text (to, subject, text), and the routes that send for a request hand the
        // provider text only (src/utils/email-message.ts). The switches cover what the provider builds from a message; the routes' own rule
        // is the other half, and neither stands in for the other.
        disableFileAccess: true,
        disableUrlAccess: true,
      },
      settings: {
        defaultFrom: env('SMTP_FROM', 'no-reply@localhost'),
        defaultReplyTo: env('SMTP_FROM', 'no-reply@localhost'),
      },
    },
  },
});

export default config;
