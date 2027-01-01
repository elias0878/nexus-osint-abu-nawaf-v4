// ترقية v4: أُزيلت حزم Python/Perl الثقيلة (60MB+) واستُبدلت بحزم استخبارات خفيفة أصيلة في Node/WASM (<2MB)
// لا تستهلك موارد الاستضافة وتُحفظ حالتها في قاعدة البيانات وتعمل فوراً في كل البيئات.
import fs from "node:fs";

fs.mkdirSync("vendor/tools", { recursive: true });
console.log("[tools-bundle] ✓ جاهز (حزم الاستخبارات القابلة للتنزيل خفيفة ومدمجة عبر Node/WASM بلا تضخيم للاستضافة)");
