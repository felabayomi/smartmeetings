import { AllDayEventForm } from './all-day-event-form';
import React, { useState } from "react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import {
  useCreateMeeting,
  useUpdateMeeting,
  useDeleteMeeting,
  customFetch,
} from "@workspace/api-client-react";
import type { Meeting } from "@workspace/api-client-react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { cn } from "@/lib/utils";
import { APP_TZ } from "@/lib/timezone";
import { formatInTimeZone, fromZonedTime } from "date-fns-tz";
import {
  Calendar,
  Clock,
  Link2,
  MapPin,
  AlignLeft,
  User,
  Bell,
  Palette,
  Loader2,
  Trash2,
  Plus,
  X,
  AlertTriangle,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useToast } from "@/hooks/use-toast";
import confetti from "canvas-confetti";

const formSchema = z.object({
  title: z.string().min(1, "Title is required"),
  startTime: z.string().min(1, "Start time is required"),
  endTime: z.string().optional().nullable(),
  description: z.string().optional().nullable(),
  location: z.string().optional().nullable(),
  meetingUrl: z
    .string()
    .url("Must be a valid URL")
    .optional()
    .nullable()
    .or(z.literal("")),
  organizer: z.string().optional().nullable(),
  reminderMinutes: z.coerce.number().optional().nullable(),
  reminderMinutes2: z.coerce.number().optional().nullable(),
  reminderMinutes3: z.coerce.number().optional().nullable(),
  reminderMinutes4: z.coerce.number().optional().nullable(),
  color: z.string().optional().nullable(),
});

type FormValues = z.infer<typeof formSchema>;

const COLORS = [
  { value: "#6366f1", label: "Indigo" },
  { value: "#ec4899", label: "Rose" },
  { value: "#8b5cf6", label: "Violet" },
  { value: "#10b981", label: "Emerald" },
  { value: "#f59e0b", label: "Amber" },
  { value: "#3b82f6", label: "Blue" },
];

interface MeetingFormProps {
  initialData?: Partial<Meeting> & { seriesId?: string | null; recurrence?: RecurrenceRule | null };
  onSuccess: () => void;
  onCancel: () => void;
  isAiExtracted?: boolean;
  aiReviewProgress?: { current: number; total: number };
}

type RecurrenceRule = { frequency: string; interval: number; timezone: string; weekdays: number[]; count: number | null; until: string | null };
type AiReviewField = "title" | "date" | "startTime" | "endTime" | "timezone" | "recurrence" | "location" | "organizer" | "meetingUrl";
type AiReviewFlag = { field: AiReviewField; reason: string };
const AI_REVIEW_FIELDS = new Set<AiReviewField>([
  "title", "date", "startTime", "endTime", "timezone", "recurrence", "location", "organizer", "meetingUrl",
]);

function reviewFieldLabel(field: AiReviewField): string {
  return {
    title: "Title",
    date: "Date",
    startTime: "Start time",
    endTime: "End time",
    timezone: "Timezone",
    recurrence: "Repeat rule",
    location: "Location",
    organizer: "Organizer",
    meetingUrl: "Meeting link",
  }[field];
}

function TimedMeetingForm({
  initialData,
  onSuccess,
  onCancel,
  isAiExtracted,
  aiReviewProgress,
}: MeetingFormProps) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const isEditing = !!initialData?.id;
  const initialRule = initialData?.recurrence;
  const initialEventTimezone = initialRule?.timezone || initialData?.timezone || APP_TZ;
  const [eventTimezone,setEventTimezone] = useState(initialEventTimezone);
  const [frequency,setFrequency] = useState(initialRule?.frequency || "none");
  const [repeatInterval,setRepeatInterval] = useState(initialRule?.interval || 1);
  const [weekdays,setWeekdays] = useState<number[]>(initialRule?.weekdays || []);
  const [ending,setEnding] = useState(initialRule?.count ? "count" : initialRule?.until ? "until" : "never");
  const [repeatCount,setRepeatCount] = useState(initialRule?.count || 10);
  const [repeatUntil,setRepeatUntil] = useState(initialRule?.until || "");
  const [seriesScope,setSeriesScope] = useState("single");
  const seriesMutation = useMutation({
    mutationFn: (body: Record<string,unknown>) => customFetch(`/api/meetings/${initialData?.id}/series`, {method:"POST",responseType:"json",body:JSON.stringify(body)}),
    onSuccess: () => { queryClient.invalidateQueries({queryKey:["/api/meetings"]}); toast({title:"Recurring series updated"}); onSuccess(); },
    onError: (error: Error) => toast({variant:"destructive",title:"Could not update series",description:error.message}),
  });

  const createMutation = useCreateMeeting({
    mutation: {
      onSuccess: () => {
        queryClient.invalidateQueries({ queryKey: ["/api/meetings"] });
        toast({ title: "Meeting created!" });
        confetti({
          particleCount: 100,
          spread: 70,
          origin: { y: 0.6 },
          colors: ["#6366f1", "#a855f7", "#ec4899"],
        });
        onSuccess();
      },
      onError: (err: any) => {
        toast({
          variant: "destructive",
          title: "Failed to create",
          description: err.message,
        });
      },
    },
  });

  const updateMutation = useUpdateMeeting({
    mutation: {
      onSuccess: () => {
        queryClient.invalidateQueries({ queryKey: ["/api/meetings"] });
        toast({ title: "Meeting updated!" });
        onSuccess();
      },
      onError: (err: any) => {
        toast({
          variant: "destructive",
          title: "Failed to update",
          description: err.message,
        });
      },
    },
  });

  const deleteMutation = useDeleteMeeting({
    mutation: {
      onSuccess: () => {
        queryClient.invalidateQueries({ queryKey: ["/api/meetings"] });
        toast({ title: "Meeting deleted" });
        onSuccess();
      },
    },
  });

  // Format each absolute timestamp exactly once in the event timezone.
  const formatForInput = (dateString?: string | null) =>
    dateString ? formatInTimeZone(dateString, initialEventTimezone, "yyyy-MM-dd'T'HH:mm") : "";

  // Track how many reminder slots are visible (1–3)
  const countInitialSlots = () => {
    let c = 1;
    if ((initialData as any)?.reminderMinutes2 != null) c = 2;
    if ((initialData as any)?.reminderMinutes3 != null) c = 3;
    if ((initialData as any)?.reminderMinutes4 != null) c = 4;
    return c;
  };
  const [reminderCount, setReminderCount] = useState(countInitialSlots);
  const [aiTimeVerified, setAiTimeVerified] = useState(!isAiExtracted);
  const reviewFlags = isAiExtracted && Array.isArray((initialData as any)?.reviewFlags)
    ? ((initialData as any).reviewFlags as AiReviewFlag[]).filter(
        (flag) =>
          flag &&
          AI_REVIEW_FIELDS.has(flag.field) &&
          typeof flag.reason === "string" &&
          flag.reason.trim().length > 0,
      )
    : [];
  const extractionConfidence = typeof (initialData as any)?.confidence === "number"
    ? (initialData as any).confidence as number
    : null;
  const focusedReviewFlags = reviewFlags.length
    ? reviewFlags
    : extractionConfidence !== null && extractionConfidence < 0.8
      ? [{ field: "startTime" as const, reason: "The overall extraction confidence is low. Compare the important details with the invitation." }]
      : [];
  const flagsFor = (...fields: AiReviewField[]) =>
    focusedReviewFlags.filter((flag) => fields.includes(flag.field));
  const reviewInputClass = (...fields: AiReviewField[]) =>
    flagsFor(...fields).length
      ? "border-amber-500 bg-amber-50/70 ring-2 ring-amber-300/50 dark:bg-amber-950/20"
      : "";
  const reviewMessage = (...fields: AiReviewField[]) => {
    const messages = flagsFor(...fields).map((flag) => flag.reason);
    return messages.length ? (
      <p className="mt-1 text-xs font-medium text-amber-700 dark:text-amber-300">
        Needs attention: {messages.join(" ")}
      </p>
    ) : null;
  };
  const sourceTimezone =
    (initialData as any)?.sourceTimezone || initialData?.timezone;
  const timezoneReview =
    isAiExtracted && initialData?.startTime
      ? {
          source:
            sourceTimezone && sourceTimezone !== APP_TZ
              ? formatInTimeZone(
                  initialData.startTime,
                  sourceTimezone,
                  "EEE, MMM d, yyyy 'at' h:mm a zzz",
                )
              : null,
          local: formatInTimeZone(
            initialData.startTime,
            APP_TZ,
            "EEE, MMM d, yyyy 'at' h:mm a zzz",
          ),
        }
      : null;

  const form = useForm<FormValues>({
    resolver: zodResolver(formSchema),
    defaultValues: {
      title: initialData?.title || "",
      startTime:
        formatForInput(initialData?.startTime) ||
        (isAiExtracted ? "" : formatForInput(new Date().toISOString())),
      endTime: formatForInput(initialData?.endTime) || "",
      description: initialData?.description || "",
      location: initialData?.location || "",
      meetingUrl: initialData?.meetingUrl || "",
      organizer: initialData?.organizer || "",
      reminderMinutes: initialData?.reminderMinutes ?? 15,
      reminderMinutes2: (initialData as any)?.reminderMinutes2 ?? null,
      reminderMinutes3: (initialData as any)?.reminderMinutes3 ?? null,
      reminderMinutes4: (initialData as any)?.reminderMinutes4 ?? null,
      color: initialData?.color || "#6366f1",
    },
  });

  const onSubmit = (values: FormValues) => {
    let recurrence: RecurrenceRule | null = null;
    try {
      new Intl.DateTimeFormat("en",{timeZone:eventTimezone}).format();
      if (frequency !== "none") {
        if (!Number.isInteger(repeatInterval) || repeatInterval < 1 || repeatInterval > 365) throw new Error("Repeat interval must be 1–365.");
        if (ending === "count" && (!Number.isInteger(repeatCount) || repeatCount < 1 || repeatCount > 1000)) throw new Error("Occurrence count must be 1–1000.");
        if (ending === "until" && (!repeatUntil || repeatUntil < values.startTime.slice(0,10))) throw new Error("Choose an end date on or after the meeting date.");
        recurrence = {frequency, interval:repeatInterval, timezone:eventTimezone, weekdays, count:ending === "count" ? repeatCount : null, until:ending === "until" ? repeatUntil : null};
      }
    } catch(error) { toast({variant:"destructive",title:"Check recurrence settings",description:error instanceof Error ? error.message : "Invalid timezone"}); return; }
    const toIso = (val?: string | null) => val ? fromZonedTime(val,eventTimezone).toISOString() : null;
    for (const value of [values.startTime,values.endTime].filter(Boolean) as string[]) {
      if (formatInTimeZone(fromZonedTime(value,eventTimezone),eventTimezone,"yyyy-MM-dd'T'HH:mm") !== value.slice(0,16)) {
        toast({variant:"destructive",title:"This local time does not exist",description:"Choose a time outside the daylight-saving clock change."}); return;
      }
    }
    if (values.endTime && values.endTime <= values.startTime) { toast({variant:"destructive",title:"End time must follow start time"}); return; }

    const payload = {
      ...values,
      startTime: toIso(values.startTime)!,
      endTime: toIso(values.endTime),
      timezone: eventTimezone,
      recurrence,
      sourceScanId: !isEditing ? (initialData as any)?.sourceScanId : undefined,
      // Only send slots that are visible; clear hidden ones
      reminderMinutes2: reminderCount >= 2 ? values.reminderMinutes2 : null,
      reminderMinutes3: reminderCount >= 3 ? values.reminderMinutes3 : null,
      reminderMinutes4: reminderCount >= 4 ? values.reminderMinutes4 : null,
    };

    if (isEditing && initialData.id && ((initialData.seriesId && seriesScope !== "single") || (!initialData.seriesId && recurrence))) {
      seriesMutation.mutate({action:"update",scope:initialData.seriesId?seriesScope:"all",meeting:payload,recurrence});
    } else if (isEditing && initialData.id) {
      updateMutation.mutate({ id: initialData.id, data: payload });
    } else {
      createMutation.mutate({ data: payload });
    }
  };

  const reminderFields = ["reminderMinutes","reminderMinutes2","reminderMinutes3","reminderMinutes4"] as const;
  const removeReminder = (index:number) => {
    const values = reminderFields.map(key=>form.getValues(key) ?? null);
    values.splice(index,1); values.push(null);
    reminderFields.forEach((key,i)=>form.setValue(key,values[i]));
    setReminderCount(count=>Math.max(1,count-1));
  };
  const isPending = createMutation.isPending || updateMutation.isPending || seriesMutation.isPending || deleteMutation.isPending;

  return (
    <div className="bg-card rounded-2xl overflow-hidden shadow-2xl border border-border flex flex-col max-h-[90vh]">
      <div className="bg-gradient-to-r from-primary/10 to-accent/5 p-6 border-b border-border flex justify-between items-start">
        <div>
          <h2 className="text-2xl font-display font-bold text-foreground">
            {isAiExtracted
              ? "Review AI Details"
              : isEditing
                ? "Edit Meeting"
                : "New Meeting"}
          </h2>
          {isAiExtracted && (
            <p className="text-sm text-primary mt-1 flex items-center">
              <SparklesIcon className="w-3 h-3 mr-1" />
              Extracted from screenshot. Please verify.
              {aiReviewProgress && aiReviewProgress.total > 1
                ? ` Meeting ${aiReviewProgress.current} of ${aiReviewProgress.total}.`
                : ""}
            </p>
          )}
        </div>
        {isEditing && (
          <Button
            variant="ghost"
            size="icon"
            className="text-destructive hover:text-destructive hover:bg-destructive/10"
            onClick={() => {
              const label = initialData.seriesId && seriesScope !== "single" ? (seriesScope === "all" ? "the entire recurring series" : "this and all future occurrences") : "this occurrence";
              if (confirm(`Delete ${label}?`)) {
                if (initialData.seriesId && seriesScope !== "single") seriesMutation.mutate({action:"delete",scope:seriesScope});
                else deleteMutation.mutate({ id: initialData.id! });
              }
            }}
            disabled={isPending}
          >
            {deleteMutation.isPending ? (
              <Loader2 className="w-5 h-5 animate-spin" />
            ) : (
              <Trash2 className="w-5 h-5" />
            )}
          </Button>
        )}
      </div>

      <div className="overflow-y-auto p-6 flex-1 custom-scrollbar">
        <Form {...form}>
          <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-6">
            {isAiExtracted && (
              <div className="rounded-2xl border-2 border-amber-400 bg-amber-50 p-4 text-amber-950 dark:bg-amber-950/30 dark:text-amber-100">
                <div className="flex gap-3">
                  <AlertTriangle className="h-5 w-5 flex-shrink-0 mt-0.5" />
                  <div>
                    <p className="font-bold">
                      {focusedReviewFlags.length
                        ? `${focusedReviewFlags.length} extracted ${focusedReviewFlags.length === 1 ? "field needs" : "fields need"} extra attention`
                        : "Verify the date, time, and timezone"}
                    </p>
                    {focusedReviewFlags.length > 0 && (
                      <ul className="mt-2 space-y-1 text-sm list-disc pl-5">
                        {focusedReviewFlags.map((flag, index) => (
                          <li key={`${flag.field}-${index}`}>
                            <strong>{reviewFieldLabel(flag.field)}:</strong> {flag.reason}
                          </li>
                        ))}
                      </ul>
                    )}
                    {focusedReviewFlags.length === 0 && (
                      <p className="text-sm mt-2">
                        No specific uncertainty was detected. Compare the important details with the invitation before saving.
                      </p>
                    )}
                    {timezoneReview?.source && (
                      <p className="text-sm mt-2">
                        <strong>Invitation time:</strong>{" "}
                        {timezoneReview.source} ({sourceTimezone})
                      </p>
                    )}
                    {timezoneReview && (
                      <p className="text-sm mt-1">
                        <strong>Your calendar:</strong> {timezoneReview.local} (
                        {APP_TZ})
                      </p>
                    )}
                    <label className="mt-3 flex items-start gap-2 text-sm font-semibold cursor-pointer">
                      <input
                        type="checkbox"
                        className="mt-0.5 h-4 w-4"
                        checked={aiTimeVerified}
                        onChange={(event) =>
                          setAiTimeVerified(event.target.checked)
                        }
                      />
                      I compared the highlighted details with the invitation and verified that the calendar date, time, and timezone are correct.
                    </label>
                  </div>
                </div>
              </div>
            )}

            <section className="space-y-3 rounded-xl border p-4">
              <h3 className="font-semibold">Repeat meeting</h3>
              {initialData?.seriesId && <label className="block space-y-1 text-sm">Apply edits or deletion to
                <select className="w-full rounded-md border bg-background p-2" value={seriesScope} onChange={e=>setSeriesScope(e.target.value)}>
                  <option value="single">Only this occurrence</option><option value="future">This and future occurrences</option><option value="all">Entire series</option>
                </select>
              </label>}
              <label className="block space-y-1 text-sm">Event timezone (IANA name)
                <Input className={reviewInputClass("timezone")} value={eventTimezone} onChange={e=>setEventTimezone(e.target.value)} placeholder="America/New_York" />
              </label>
              {reviewMessage("timezone")}
              <p className="text-xs text-muted-foreground">The start and end fields below use this timezone. Repeats keep the same local time through daylight-saving changes.</p>
              <fieldset disabled={Boolean(initialData?.seriesId && seriesScope === "single")} className="space-y-3 disabled:opacity-60">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <label className="text-sm space-y-1">Frequency
                    <select className="w-full rounded-md border bg-background p-2" value={frequency} onChange={e=>setFrequency(e.target.value)}>
                      {!initialData?.seriesId && <option value="none">Does not repeat</option>}
                      <option value="daily">Days</option><option value="weekly">Weeks</option><option value="monthly">Months</option><option value="yearly">Years</option>
                    </select>
                  </label>
                  {frequency !== "none" && <label className="text-sm space-y-1">Repeat every
                    <Input type="number" min={1} max={365} value={repeatInterval} onChange={e=>setRepeatInterval(Number(e.target.value))}/>
                  </label>}
                </div>
                {frequency === "weekly" && <div><p className="text-sm mb-2">On these weekdays (leave empty to use the start day)</p><div className="flex flex-wrap gap-3">{["Sun","Mon","Tue","Wed","Thu","Fri","Sat"].map((name,day)=><label key={day} className="flex items-center gap-1 text-sm"><input type="checkbox" checked={weekdays.includes(day)} onChange={e=>setWeekdays(items=>e.target.checked?[...items,day]:items.filter(d=>d!==day))}/>{name}</label>)}</div></div>}
                {frequency !== "none" && <div className="grid grid-cols-1 sm:grid-cols-2 gap-3"><label className="text-sm space-y-1">Ends
                  <select className="w-full rounded-md border bg-background p-2" value={ending} onChange={e=>setEnding(e.target.value)}><option value="never">Never</option><option value="count">After a number of occurrences</option><option value="until">On a date (inclusive)</option></select>
                </label>{ending === "count" && <label className="text-sm space-y-1">Occurrences (including the first)<Input type="number" min={1} max={1000} value={repeatCount} onChange={e=>setRepeatCount(Number(e.target.value))}/></label>}{ending === "until" && <label className="text-sm space-y-1">Last date<Input type="date" value={repeatUntil} onChange={e=>setRepeatUntil(e.target.value)}/></label>}</div>}
              </fieldset>
              {frequency !== "none" && <p className="text-xs text-muted-foreground">Future occurrences are populated about 18 months ahead and extended automatically. Invalid dates (such as February 30) and nonexistent daylight-saving times are skipped. Each occurrence blocks booking availability and has its own reminders.</p>}
              {initialData?.seriesId && seriesScope !== "single" && <p className="text-xs text-amber-700">This replaces the selected part of the series, including individual exceptions. For “this and future,” the occurrence count starts again here. To end the series, choose “this and future” and use the delete button.</p>}
              {isAiExtracted && <p className={cn("text-sm font-medium", flagsFor("recurrence").length && "rounded-lg bg-amber-100 p-2 text-amber-900 dark:bg-amber-950/30 dark:text-amber-200")}>Check the repeat rule against your invitation before saving. Scanning does not save the series automatically.{flagsFor("recurrence").length ? ` ${flagsFor("recurrence").map(flag => flag.reason).join(" ")}` : ""}</p>}
            </section>

            <FormField
              control={form.control}
              name="title"
              render={({ field }) => (
                <FormItem>
                  <FormLabel className="text-muted-foreground flex items-center">
                    <AlignLeft className="w-4 h-4 mr-2" /> Title
                  </FormLabel>
                  <FormControl>
                    <Input
                      placeholder="Team Sync"
                      className={cn("text-lg font-medium h-12 rounded-xl bg-background border-border shadow-sm focus-visible:ring-primary/20", reviewInputClass("title"))}
                      {...field}
                    />
                  </FormControl>
                  {reviewMessage("title")}
                  <FormMessage />
                </FormItem>
              )}
            />

            <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
              <FormField
                control={form.control}
                name="startTime"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel className="text-muted-foreground flex items-center">
                      <Calendar className="w-4 h-4 mr-2" /> Start Time (
                      {eventTimezone})
                    </FormLabel>
                    <FormControl>
                      <Input
                        type="datetime-local"
                        className={cn("h-11 rounded-xl bg-background", reviewInputClass("date", "startTime"))}
                        {...field}
                      />
                    </FormControl>
                    {reviewMessage("date", "startTime")}
                    <FormMessage />
                  </FormItem>
                )}
              />

              <FormField
                control={form.control}
                name="endTime"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel className="text-muted-foreground flex items-center">
                      <Clock className="w-4 h-4 mr-2" /> End Time
                    </FormLabel>
                    <FormControl>
                      <Input
                        type="datetime-local"
                        className={cn("h-11 rounded-xl bg-background", reviewInputClass("endTime"))}
                        {...field}
                        value={field.value || ""}
                      />
                    </FormControl>
                    {reviewMessage("endTime")}
                    <FormMessage />
                  </FormItem>
                )}
              />
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
              <FormField
                control={form.control}
                name="location"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel className="text-muted-foreground flex items-center">
                      <MapPin className="w-4 h-4 mr-2" /> Location
                    </FormLabel>
                    <FormControl>
                      <Input
                        placeholder="Room 4B or Address"
                        className={cn("h-11 rounded-xl bg-background", reviewInputClass("location"))}
                        {...field}
                        value={field.value || ""}
                      />
                    </FormControl>
                    {reviewMessage("location")}
                    <FormMessage />
                  </FormItem>
                )}
              />

              <FormField
                control={form.control}
                name="meetingUrl"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel className="text-muted-foreground flex items-center">
                      <Link2 className="w-4 h-4 mr-2" /> Video Link
                    </FormLabel>
                    <FormControl>
                      <Input
                        placeholder="https://zoom.us/..."
                        type="url"
                        className={cn("h-11 rounded-xl bg-background", reviewInputClass("meetingUrl"))}
                        {...field}
                        value={field.value || ""}
                      />
                    </FormControl>
                    {reviewMessage("meetingUrl")}
                    <FormMessage />
                  </FormItem>
                )}
              />
            </div>

            <FormField
              control={form.control}
              name="organizer"
              render={({ field }) => (
                <FormItem>
                  <FormLabel className="text-muted-foreground flex items-center">
                    <User className="w-4 h-4 mr-2" /> Organizer
                  </FormLabel>
                  <FormControl>
                    <Input
                      placeholder="Name or Email"
                      className={cn("h-11 rounded-xl bg-background", reviewInputClass("organizer"))}
                      {...field}
                      value={field.value || ""}
                    />
                  </FormControl>
                  {reviewMessage("organizer")}
                  <FormMessage />
                </FormItem>
              )}
            />

            <FormField
              control={form.control}
              name="description"
              render={({ field }) => (
                <FormItem>
                  <FormLabel className="text-muted-foreground flex items-center">
                    <AlignLeft className="w-4 h-4 mr-2" /> Notes / Description
                  </FormLabel>
                  <FormControl>
                    <Textarea
                      placeholder="Agenda items..."
                      className="min-h-[100px] rounded-xl bg-background resize-none"
                      {...field}
                      value={field.value || ""}
                    />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />

            <div className="grid grid-cols-1 md:grid-cols-2 gap-6 pb-6">
              {/* Multi-reminder section */}
              <div className="md:col-span-2 space-y-3">
                <div className="flex items-center justify-between">
                  <span className="text-sm font-medium text-muted-foreground flex items-center">
                    <Bell className="w-4 h-4 mr-2" /> Reminders
                    <span className="ml-2 text-xs text-muted-foreground/60">
                      ({reminderCount}/4)
                    </span>
                  </span>
                  {reminderCount < 4 && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-7 px-2 text-xs text-primary hover:text-primary hover:bg-primary/10 rounded-lg"
                      onClick={() => {form.setValue(reminderFields[reminderCount],15);setReminderCount((c) => Math.min(4, c + 1));}}
                    >
                      <Plus className="w-3 h-3 mr-1" /> Add reminder
                    </Button>
                  )}
                </div>

                {/* Slot 1 — always visible */}
                <ReminderSlot
                  label="1st reminder"
                  value={form.watch("reminderMinutes")}
                  onChange={(v) => form.setValue("reminderMinutes", v)}
                  canRemove={false}
                />

                {/* Slot 2 */}
                {reminderCount >= 2 && (
                  <ReminderSlot
                    label="2nd reminder"
                    value={form.watch("reminderMinutes2")}
                    onChange={(v) => form.setValue("reminderMinutes2", v)}
                    canRemove
                    onRemove={() => removeReminder(1)}
                  />
                )}

                {/* Slot 3 */}
                {reminderCount >= 3 && (
                  <ReminderSlot
                    label="3rd reminder"
                    value={form.watch("reminderMinutes3")}
                    onChange={(v) => form.setValue("reminderMinutes3", v)}
                    canRemove
                    onRemove={() => removeReminder(2)}
                  />
                )}
                {reminderCount >= 4 && <ReminderSlot label="4th reminder" value={form.watch("reminderMinutes4")} onChange={v=>form.setValue("reminderMinutes4",v)} canRemove onRemove={()=>removeReminder(3)} />}
              </div>

              <FormField
                control={form.control}
                name="color"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel className="text-muted-foreground flex items-center">
                      <Palette className="w-4 h-4 mr-2" /> Color
                    </FormLabel>
                    <FormControl>
                      <div className="flex gap-2 items-center h-11">
                        {COLORS.map((color) => (
                          <button
                            key={color.value}
                            type="button"
                            onClick={() => field.onChange(color.value)}
                            className={cn(
                              "w-8 h-8 rounded-full flex-shrink-0 transition-transform",
                              field.value === color.value
                                ? "ring-2 ring-offset-2 ring-foreground scale-110"
                                : "hover:scale-110 opacity-70 hover:opacity-100",
                            )}
                            style={{ backgroundColor: color.value }}
                            title={color.label}
                          />
                        ))}
                      </div>
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
            </div>
          </form>
        </Form>
      </div>

      <div className="p-6 border-t border-border bg-muted/30 flex justify-end gap-3 mt-auto">
        <Button
          variant="outline"
          onClick={onCancel}
          className="rounded-xl h-11 px-6 font-semibold"
          disabled={isPending}
        >
          Cancel
        </Button>
        <Button
          onClick={form.handleSubmit(onSubmit)}
          disabled={isPending || !aiTimeVerified}
          className="rounded-xl h-11 px-8 font-semibold bg-gradient-to-r from-primary to-primary/80 hover:from-primary/90 hover:to-primary shadow-lg shadow-primary/25 hover:shadow-xl hover:shadow-primary/30 transition-all hover:-translate-y-0.5 active:translate-y-0"
        >
          {isPending ? (
            <Loader2 className="w-5 h-5 animate-spin" />
          ) : (
            "Save Meeting"
          )}
        </Button>
      </div>
    </div>
  );
}

const REMINDER_OPTIONS = [
  { value: 0, label: "At time of event" },
  { value: 5, label: "5 minutes before" },
  { value: 10, label: "10 minutes before" },
  { value: 15, label: "15 minutes before" },
  { value: 30, label: "30 minutes before" },
  { value: 60, label: "1 hour before" },
  { value: 120, label: "2 hours before" },
  { value: 360, label: "6 hours before" },
  { value: 720, label: "12 hours before" },
  { value: 1440, label: "1 day before" },
  { value: 2880, label: "2 days before" },
  { value: 4320, label: "3 days before" },
  { value: 10080, label: "1 week before" },
];

interface ReminderSlotProps {
  label: string;
  value?: number | null;
  onChange: (v: number | null) => void;
  canRemove: boolean;
  onRemove?: () => void;
}

function ReminderSlot({
  label,
  value,
  onChange,
  canRemove,
  onRemove,
}: ReminderSlotProps) {
  return (
    <div className="flex items-center gap-2">
      <Select
        value={value?.toString() ?? "15"}
        onValueChange={(v) => onChange(parseInt(v))}
      >
        <SelectTrigger className="h-10 rounded-xl bg-background flex-1 text-sm">
          <SelectValue placeholder="Choose time" />
        </SelectTrigger>
        <SelectContent>
          {REMINDER_OPTIONS.map((opt) => (
            <SelectItem key={opt.value} value={opt.value.toString()}>
              {opt.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {canRemove && (
        <button
          type="button"
          onClick={onRemove}
          className="w-8 h-8 flex items-center justify-center rounded-lg text-muted-foreground hover:text-destructive hover:bg-destructive/10 transition-colors flex-shrink-0"
          title={`Remove ${label}`}
        >
          <X className="w-4 h-4" />
        </button>
      )}
    </div>
  );
}

// Inline sparkes icon for simplicity
function SparklesIcon(props: React.SVGProps<SVGSVGElement>) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinelinejoin="round"
      {...props}
    >
      <path d="M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z" />
    </svg>
  );
}

export function MeetingForm(props: MeetingFormProps) {
  return props.initialData?.allDay ? <AllDayEventForm event={props.initialData} onSuccess={props.onSuccess}/> : <TimedMeetingForm {...props}/>;
}
