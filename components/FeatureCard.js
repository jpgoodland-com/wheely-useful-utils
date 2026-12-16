"use client";

import Link from "next/link";
import { ArrowRight, Dices, ListChecks, Users, CircleDot, Construction, Coffee, CalendarRange } from "lucide-react";
import styles from "./FeatureCard.module.css";

const ICON_MAP = {
  Dices,
  ListChecks,
  Users,
  CircleDot,
  Coffee,
  CalendarRange,
};

export function FeatureCard({ name, description, icon, href, color, status }) {
  const Icon = ICON_MAP[icon] || Dices;
  const isComingSoon = status === "dev";

  const cardContent = (
    <>
      <div className={styles.header}>
        <div
          className={styles.iconWrapper}
          style={{ background: `${color}22` }}
        >
          <Icon size={24} style={{ color }} />
        </div>
        <h3 className={styles.name}>{name}</h3>
      </div>

      <p className={styles.description}>{description}</p>

      <div className={styles.footer}>
        {isComingSoon ? (
          <span
            className={styles.badge}
            style={{ background: "rgb(var(--warning-rgb) / 0.15)", color: "var(--warning-text)" }}
          >
            <Construction size={12} aria-hidden="true" /> Coming Soon
          </span>
        ) : (
          <span
            className={styles.badge}
            // The feature colour alone isn't readable on its own tint, so
            // the text is blended toward the theme's text colour.
            style={{ background: `${color}22`, color: `color-mix(in srgb, ${color} 45%, var(--text-main))` }}
          >
            Live
          </span>
        )}

        <span className={styles.arrow}>
          Open <ArrowRight size={16} />
        </span>
      </div>
    </>
  );

  if (isComingSoon) {
    return (
      <div
        className={`${styles.card} ${styles.comingSoon}`}
        style={{ "--accent": color, borderTop: `none` }}
      >
        <div
          style={{
            position: "absolute",
            top: 0,
            left: 0,
            right: 0,
            height: "4px",
            background: `linear-gradient(90deg, ${color}, ${color}88)`,
            borderRadius: "20px 20px 0 0",
          }}
        />
        {cardContent}
      </div>
    );
  }

  return (
    <Link
      href={href}
      className={styles.card}
      style={{ "--accent": color }}
    >
      <div
        style={{
          position: "absolute",
          top: 0,
          left: 0,
          right: 0,
          height: "4px",
          background: `linear-gradient(90deg, ${color}, ${color}88)`,
          borderRadius: "20px 20px 0 0",
        }}
      />
      {cardContent}
    </Link>
  );
}
