import type {ReactNode} from 'react';
import Link from '@docusaurus/Link';
import useDocusaurusContext from '@docusaurus/useDocusaurusContext';
import Layout from '@theme/Layout';
import Heading from '@theme/Heading';
import CodeBlock from '@theme/CodeBlock';

import styles from './index.module.css';

const installCode = `npm install @getoeteter/discord-transcripts`;

const usageCode = `import { createTranscript } from "@getoeteter/discord-transcripts";

const result = await createTranscript(channel, {
  theme: "dark",
  enableSearch: true,
});

await interaction.editReply({
  files: [{ attachment: result.buffer, name: result.filename }],
});`;

function HomepageHeader() {
  const {siteConfig} = useDocusaurusContext();
  return (
    <header className={styles.heroBanner}>
      <div className="container">
        <div className={styles.heroContent}>
          <div className={styles.heroText}>
            <Heading as="h1" className={styles.heroTitle}>
              {siteConfig.title}
            </Heading>
            <p className={styles.heroSubtitle}>{siteConfig.tagline}</p>
            <p className={styles.heroDescription}>
              One HTML file with the CSS and scripts inlined. Dark and light themes,
              polls, voice messages, threads and search.
            </p>
            <div className={styles.buttons}>
              <Link
                className="button button--primary button--lg"
                to="/docs/">
                Get started
              </Link>
              <Link
                className="button button--outline button--lg"
                to="/docs/api-reference">
                API Reference
              </Link>
            </div>
            <div className={styles.installBlock}>
              <CodeBlock language="bash">{installCode}</CodeBlock>
            </div>
          </div>
        </div>
      </div>
    </header>
  );
}

type FeatureItem = {
  title: string;
  description: ReactNode;
};

const FeatureList: FeatureItem[] = [
  {
    title: 'discord.js support',
    description: (
      <>
        Pass a channel and get HTML back. Message fetching, role resolution
        and member colors are handled for you.
      </>
    ),
  },
  {
    title: 'Self-contained output',
    description: (
      <>
        A single HTML file with all CSS and JS inlined. No external fonts,
        scripts or stylesheets. Media loads from Discord's CDN unless you
        set <code>embedMedia</code>.
      </>
    ),
  },
  {
    title: 'Discord message types',
    description: (
      <>
        Embeds, polls, voice messages, threads, slash commands, reactions,
        stickers, components (V1 + V2), and 24+ syntax-highlighted languages.
      </>
    ),
  },
  {
    title: 'Dark and light themes',
    description: (
      <>
        Discord's dark and light themes, built on CSS variables.
        Add your own CSS or change the font.
      </>
    ),
  },
  {
    title: 'Interactive features',
    description: (
      <>
        Message search, date navigation, user stats, image lightbox,
        collapsible embeds, copy buttons, and pagination.
      </>
    ),
  },
  {
    title: 'Standalone mode',
    description: (
      <>
        Without discord.js, pass your own data to <code>generateTranscriptHtml</code> and
        get the same output.
      </>
    ),
  },
];

function Feature({title, description}: FeatureItem) {
  return (
    <div className={styles.featureCard}>
      <Heading as="h3">{title}</Heading>
      <p>{description}</p>
    </div>
  );
}

function HomepageCode() {
  return (
    <section className={styles.codeSection}>
      <div className="container">
        <div className="row">
          <div className="col col--8 col--offset-2">
            <Heading as="h2" className="text--center">
              Attach a transcript to a reply
            </Heading>
            <CodeBlock language="typescript" title="bot.ts">
              {usageCode}
            </CodeBlock>
          </div>
        </div>
      </div>
    </section>
  );
}

function HomepageFeatures(): ReactNode {
  return (
    <section className={styles.features}>
      <div className="container">
        <div className={styles.featureGrid}>
          {FeatureList.map((props) => (
            <Feature key={props.title} {...props} />
          ))}
        </div>
      </div>
    </section>
  );
}

export default function Home(): ReactNode {
  return (
    <Layout
      title="Discord Transcript Generator"
      description="Generate self-contained HTML transcripts from Discord channels. Supports embeds, polls, voice messages, themes, search, and more.">
      <HomepageHeader />
      <main>
        <HomepageFeatures />
        <HomepageCode />
      </main>
    </Layout>
  );
}
