"use client";
import { RoleBar } from "@/components/RoleBar";
import { FaceSearchStudio } from "@/components/FaceModal";

export default function FacesPage() {
  return (
    <main className="mx-auto max-w-6xl space-y-5 px-4 py-6">
      <header className="nexus-glass flex flex-col gap-3 rounded-2xl px-5 py-4 lg:flex-row lg:items-center lg:justify-between">
        <div>
          <div className="flex items-center gap-2">
            <h1 className="text-xl font-black text-emerald-300">🧑 مختبر الذكاء البيومتري ومطابقة الوجوه (128D)</h1>
            <span className="tactical-badge rounded-full px-2 py-0.5 text-[10px] font-bold">WASM NEURAL BIOMETRICS</span>
          </div>
          <p className="mt-0.5 text-xs text-slate-400">
            كشف الوجوه واقتطاعها تلقائياً · مقارنة البصمة البيومترية 128D لشخص واحد عبر زوايا وخلفيات مختلفة · البحث العكسي بالوجه المقصوص
          </p>
        </div>
        <RoleBar />
      </header>

      <FaceSearchStudio />
    </main>
  );
}
