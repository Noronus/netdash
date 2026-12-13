import React from 'react'
import { Full } from '../api'
import HexGrid from '../components/HexGrid'
import VerifyCard from '../components/VerifyCard'
import TripwireCard from '../components/TripwireCard'
import IncidentTimeline from '../components/IncidentTimeline'
import UptimeStrips from '../components/UptimeStrips'
import HeartbeatCard from '../components/HeartbeatCard'
import { Card } from '../components/ui'
import NetWeather from '../components/NetWeather'

/** everything that answers "is anything quietly wrong?" on one page */
export default function Health({ full }: { full: Full }) {
  return (
    <div className="grid">
      <div className="c12">
        <Card title="Network at a glance"><HexGrid full={full} /></Card>
      </div>
      <div className="c4 col" style={{ gap: 16 }}>
        <Card title="Network weather"><NetWeather full={full} /></Card>
      </div>
      <div className="c8 col" style={{ gap: 16 }}>
        <TripwireCard full={full} />
      </div>
      <div className="c6 col" style={{ gap: 16 }}>
        <VerifyCard full={full} />
      </div>
      <div className="c6 col" style={{ gap: 16 }}>
        <IncidentTimeline full={full} />
        <UptimeStrips full={full} />
      </div>
      <div className="c12 col">
        <HeartbeatCard full={full} />
      </div>
    </div>
  )
}
