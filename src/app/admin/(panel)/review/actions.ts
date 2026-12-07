"use server";

import { redirect } from "next/navigation";
import { adminAction, bool, req, str } from "@/lib/admin/action";
import { ValidationError } from "@/modules/_shared/errors";
import {
  approveImageRightsInBulk,
  approveReviewItem,
  rejectReviewItem,
} from "@/modules/review-queue/service";

export const approveReviewAction = adminAction(async ({ ctx }, fd) => {
  await approveReviewItem(ctx, req(fd, "id"), {
    note: str(fd, "note"),
    value: str(fd, "value"),
    markVerified: bool(fd, "markVerified"),
    choice: str(fd, "choice"),
  });
  redirect("/admin/review?done=approved");
});

export const rejectReviewAction = adminAction(async ({ ctx }, fd) => {
  await rejectReviewItem(ctx, req(fd, "id"), str(fd, "note") ?? "");
  redirect("/admin/review?done=rejected");
});

/** Approves the open image-rights checks of one provider (up to BULK_IMAGE_RIGHTS_LIMIT). */
export const approveImageRightsBulkAction = adminAction(async ({ ctx }, fd) => {
  if (!bool(fd, "confirmed"))
    throw new ValidationError("Confirm that you checked the licence", [
      { path: "confirmed", message: "Required" },
    ]);
  const n = await approveImageRightsInBulk(ctx, {
    provider: req(fd, "provider"),
    note: str(fd, "note") ?? "",
  });
  return `${n} image${n === 1 ? "" : "s"} approved`;
});
