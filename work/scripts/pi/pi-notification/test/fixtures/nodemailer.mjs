// CJS preloads must patch the same ESM instance as the delivery worker, not require("nodemailer").
export { default } from "nodemailer";
