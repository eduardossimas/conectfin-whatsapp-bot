process.env.PAYMENT_REMINDER_DAY_OF_WEEK = "segunda";
const { getTargetWeekday } = await import("./services/scheduler-service.js");
console.log("segunda ->", getTargetWeekday("segunda"));
console.log("terça-feira ->", getTargetWeekday("terça-feira"));
console.log("5 ->", getTargetWeekday("5"));
console.log("diario ->", getTargetWeekday("diario"));
try { getTargetWeekday("banana"); } catch (e) { console.log("inválido ->", e.message); }
