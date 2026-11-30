import { AppErrorBoundary } from "@/components/common/AppErrorBoundary";
import { StructuredData } from "@/components/marketing/StructuredData";
import { WebVitalsReporter } from "@/components/marketing/WebVitalsReporter";
import { LandingPage } from "@/pages/LandingPage";

export default function MarketingRoot() {
  return (
    <AppErrorBoundary scope="marketing">
      <StructuredData />
      <WebVitalsReporter />
      <LandingPage />
    </AppErrorBoundary>
  );
}
