import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const f = vi.hoisted(() => {
  const options = {
    sites: [{ id: 1, name: "موقع المطاعم" }, { id: 2, name: "موقع الألعاب" }],
    sections: [
      { id: 11, siteId: 1, name: "قسم فودوزو" },
      { id: 12, siteId: 1, name: "قسم البيتزاليا" },
      { id: 21, siteId: 2, name: "قسم القوارب" },
    ],
  };
  return {
  language: "ar", cells: [] as any[], cursor: 0,
  buttons: [] as any[], selects: [] as any[], queries: [] as any[],
  form: null as any, placeholder: false, cacheWrites: [] as any[], effects: [] as Array<() => void>,
  invalidate: vi.fn(),
  options,
  allSites: [...options.sites, { id: 3, name: "موقع بلا مهمة" }],
  allSections: [...options.sections, { id: 31, siteId: 3, name: "قسم بلا مهمة" }],
  planRow: {
    id: 51, title: "فحص فودوزو", titleEn: "Inspect Foodozo", titleUr: "فوڈوزو کا معائنہ",
    siteName: "موقع المطاعم", sectionName: "قسم فودوزو", teamName: "فريق الكهرباء", state: "active",
  },
  };
});

vi.mock("react", async original => ({
  ...await original<typeof import("react")>(),
  useEffect: (effect: () => void) => { f.effects.push(effect); },
  useState: (initial: any) => {
    const index = f.cursor++;
    if (!(index in f.cells)) f.cells[index] = typeof initial === "function" ? initial() : initial;
    return [f.cells[index], (value: any) => {
      f.cells[index] = typeof value === "function" ? value(f.cells[index]) : value;
    }];
  },
}));
vi.mock("react/jsx-runtime", async original => {
  const runtime = await original<typeof import("react/jsx-runtime")>();
  const capture = (type: any, props: any) => {
    if (type === "button") f.buttons.push(props);
    if (type === "select") f.selects.push(props);
  };
  return {
    ...runtime,
    jsx: (type: any, props: any, key: any) => { capture(type, props); return runtime.jsx(type, props, key); },
    jsxs: (type: any, props: any, key: any) => { capture(type, props); return runtime.jsxs(type, props, key); },
  };
});
vi.mock("react/jsx-dev-runtime", async original => {
  const runtime = await original<typeof import("react/jsx-dev-runtime")>();
  return { ...runtime, jsxDEV: (type: any, props: any, ...rest: any[]) => {
    if (type === "button") f.buttons.push(props);
    if (type === "select") f.selects.push(props);
    return (runtime.jsxDEV as any)(type, props, ...rest);
  } };
});
vi.mock("@/contexts/LanguageContext", () => ({
  useLanguage: () => ({ language: f.language, dir: f.language === "en" ? "ltr" : "rtl", isRTL: f.language !== "en" }),
}));
vi.mock("@/components/ui/button", () => ({
  Button: ({ size, variant, ...props }: any) => {
    f.buttons.push(props);
    return React.createElement("button", props, props.children);
  },
}));

vi.mock("@/lib/trpc", () => {
  const mutation = { useMutation: () => ({ mutateAsync: async () => ({ id: 51, kind: "retired" }) }) };
  const query = (data: any) => ({ useQuery: () => ({ data, isLoading: false, error: null }) });
  return { trpc: {
    useUtils: () => ({ pmv2: {
      simplified: { list: {
        invalidate: f.invalidate,
        setData: (key: any, updater: any) => { f.cacheWrites.push(key); updater({ items: [f.planRow], nextId: null, filterOptions: f.options }); },
      }, get: { invalidate: f.invalidate } }, tasks: { invalidate: f.invalidate },
    } }),
    pmv2: {
      targets: { sites: query(f.allSites), sections: query(f.allSections) },
      checklists: { items: { translateTitle: mutation } },
      simplified: {
        teams: query([{ id: 7, name: "فريق الكهرباء" }]),
        list: { useQuery: (input: any, config: any) => {
          f.queries.push({ input: { ...input }, config });
          const matching = (!input.siteId || input.siteId === 1) && (!input.sectionId || input.sectionId === 11);
          return { data: { items: matching || f.placeholder ? [f.planRow] : [], nextId: 50, filterOptions: f.options }, isLoading: false, isPlaceholderData: f.placeholder, error: null };
        } },
        get: { useQuery: (input: any) => ({ data: input.id === 51 ? { ...f.planRow, items: [] } : undefined, isLoading: false, error: null }) },
        create: mutation, addItem: mutation, updatePlan: mutation, updateItem: mutation,
        disableItem: mutation, deletePlan: mutation, activate: mutation, pause: mutation, resume: mutation,
      },
    },
  } };
});
vi.mock("../../client/src/pages/pmv2/SimplifiedPlanForm", () => ({
  localizedPmv2Title: (language: string, ar: string, en: string, ur: string) => language === "en" ? en || ar : language === "ur" ? ur || ar : ar,
  SimplifiedPlanForm: (props: any) => { f.form = props; return React.createElement("div", { "data-testid": "plan-editor" }, props.initialPlan?.title || "New plan editor"); },
}));

import { SimplifiedSetupTab } from "../../client/src/pages/pmv2/SimplifiedSetupTab";
import { pmv2Text } from "@/i18n/pmv2Ui";

function content(value: any): string {
  return Array.isArray(value) ? value.map(content).join("") : React.isValidElement(value)
    ? content((value.props as any).children) : value == null ? "" : String(value);
}
function render() {
  f.cursor = 0; f.buttons = []; f.selects = []; f.form = null; f.effects = [];
  return renderToStaticMarkup(React.createElement(SimplifiedSetupTab, { canDelete: true }));
}
function flushEffects() {
  const effects = [...f.effects];
  f.effects = [];
  for (const effect of effects) effect();
}
const filter = (id: "site" | "section") => f.selects.find(select => select.id === `pmv2-plan-${id}-filter`)!;
const choose = (id: "site" | "section", value: string) => { filter(id).onChange({ target: { value } }); render(); };
const button = (text: string) => f.buttons.find(item => content(item.children) === text)!;
const input = () => f.queries.at(-1)!.input;

beforeEach(() => {
  f.language = "ar"; f.cells = []; f.cursor = 0; f.buttons = []; f.selects = [];
  f.queries = []; f.form = null; f.placeholder = false; f.cacheWrites = []; f.effects = []; f.invalidate.mockReset();
  f.options = { sites: f.allSites.filter(site => site.id !== 3), sections: f.allSections.filter(section => section.id !== 31) };
});

describe("simplified PMV2 plan list filters", () => {
  it("takes choices from associated-plan options, including sections outside the displayed page", () => {
    render();
    expect(content(filter("site").children)).toContain("موقع الألعاب");
    expect(content(filter("section").children)).toContain("قسم القوارب");
    expect(content(filter("site").children)).not.toContain("موقع بلا مهمة");
    expect(content(filter("section").children)).not.toContain("قسم بلا مهمة");
    expect(input()).toEqual({ beforeId: undefined });
  });

  it("supports a section alone and resets pagination when the section changes", () => {
    render(); button("التالي").onClick(); render();
    expect(input().beforeId).toBe(50);
    choose("section", "21");
    expect(input()).toMatchObject({ beforeId: undefined, sectionId: 21 });
    expect(input().siteId).toBeUndefined();
    expect(String(filter("section").value)).toBe("21");
  });

  it("supports a site alone and both filters together; clearing resets both and the page", () => {
    render(); choose("site", "1");
    expect(input()).toMatchObject({ beforeId: undefined, siteId: 1 });
    expect(input().sectionId).toBeUndefined();
    expect(content(filter("section").children)).toContain("قسم فودوزو");
    expect(content(filter("section").children)).not.toContain("قسم القوارب");
    choose("section", "11");
    expect(input()).toMatchObject({ siteId: 1, sectionId: 11 });
    button("التالي").onClick(); render();
    button("مسح الفلاتر").onClick(); render();
    expect(input().beforeId).toBeUndefined();
    expect(input().siteId).toBeUndefined();
    expect(input().sectionId).toBeUndefined();
    expect(filter("site").value).toBe(""); expect(filter("section").value).toBe("");
  });

  it("clears a section outside the new site without discarding the selected editor", () => {
    render(); f.buttons.find(item => content(item.children).includes("فحص فودوزو"))!.onClick(); render();
    expect(f.form.initialPlan.id).toBe(51);
    choose("section", "11"); choose("site", "2");
    expect(input()).toMatchObject({ siteId: 2, beforeId: undefined });
    expect(input().sectionId).toBeUndefined();
    expect(filter("section").value).toBe("");
    expect(content(filter("section").children)).toContain("قسم القوارب");
    expect(content(filter("section").children)).not.toContain("قسم فودوزو");
    expect(f.form.initialPlan.id).toBe(51);
  });

  it("retains a section when selecting its own site", () => {
    render(); choose("section", "11");
    button("التالي").onClick(); render();
    expect(input().beforeId).toBe(50);
    choose("site", "1");
    expect(input()).toMatchObject({ siteId: 1, sectionId: 11 });
    expect(input().beforeId).toBeUndefined();
    expect(String(filter("section").value)).toBe("11");
  });

  it("shows a clear empty result when no main tasks match the selected filters", () => {
    render(); choose("site", "2"); choose("section", "21");
    const html = render();
    expect(html).toContain("لا توجد مهام رئيسية مطابقة للفلاتر");
    expect(f.buttons.some(item => content(item.children).includes("فحص فودوزو"))).toBe(false);
  });

  it.each(["ar", "en", "ur"] as const)("translates the associated filters and aligns the page in %s", language => {
    f.language = language;
    const html = render();
    expect(html).toContain(`dir="${language === "en" ? "ltr" : "rtl"}"`);
    for (const label of ["الموقع", "القسم", "كل المواقع", "كل الأقسام", "مسح الفلاتر"]) {
      const translated = pmv2Text(language, label);
      expect(html).toContain(translated);
      if (language !== "ar") expect(translated).not.toBe(label);
    }
    expect(html).toContain('for="pmv2-plan-site-filter"');
    expect(html).toContain('for="pmv2-plan-section-filter"');
  });

  it("keeps option choices but hides an old result page while a new filter is loading", () => {
    render(); choose("site", "2"); f.placeholder = true;
    const html = render();
    expect(content(filter("site").children)).toContain("موقع المطاعم");
    expect(f.buttons.some(item => content(item.children).includes("فحص فودوزو"))).toBe(false);
    expect(html).not.toContain("لا توجد مهام رئيسية مطابقة");
    expect(button("التالي").disabled).toBeTruthy();
  });

  it("updates the matching filtered cache key on deletion", async () => {
    render(); choose("site", "1"); choose("section", "11");
    f.buttons.find(item => content(item.children).includes("فحص فودوزو"))!.onClick(); render();
    await f.form.deletePlan(51);
    expect(f.cacheWrites).toEqual([{ beforeId: undefined, siteId: 1, sectionId: 11 }]);
  });

  it("reconciles vanished sections and sites after a refreshed result without discarding the editor", () => {
    render(); f.buttons.find(item => content(item.children).includes("فحص فودوزو"))!.onClick(); render();
    choose("site", "1"); choose("section", "11");
    button("التالي").onClick(); render();
    expect(input().beforeId).toBe(50);

    f.options = { ...f.options, sections: f.options.sections.filter(section => section.id !== 11) };
    render(); flushEffects(); render();
    expect(input()).toMatchObject({ beforeId: undefined, siteId: 1 });
    expect(input().sectionId).toBeUndefined();
    expect(String(filter("site").value)).toBe("1");
    expect(filter("section").value).toBe("");
    expect(f.form.initialPlan.id).toBe(51);

    choose("section", "12"); button("التالي").onClick(); render();
    f.options = {
      sites: f.options.sites.filter(site => site.id !== 1),
      sections: f.options.sections.filter(section => section.siteId !== 1),
    };
    render(); flushEffects(); render();
    expect(input().beforeId).toBeUndefined();
    expect(input().siteId).toBeUndefined();
    expect(input().sectionId).toBeUndefined();
    expect(filter("site").value).toBe(""); expect(filter("section").value).toBe("");
    expect(f.form.initialPlan.id).toBe(51);
  });

  it("does not reconcile a selected filter from placeholder options before the real result arrives", () => {
    render(); f.buttons.find(item => content(item.children).includes("فحص فودوزو"))!.onClick(); render();
    choose("site", "1"); choose("section", "11"); button("التالي").onClick(); render();
    f.placeholder = true;
    f.options = {
      sites: f.options.sites.filter(site => site.id !== 1),
      sections: f.options.sections.filter(section => section.siteId !== 1),
    };
    render(); flushEffects(); render();
    expect(input()).toEqual({ beforeId: 50, siteId: 1, sectionId: 11 });
    expect(String(filter("site").value)).toBe("1");
    expect(String(filter("section").value)).toBe("11");
    expect(f.form.initialPlan.id).toBe(51);
  });
});
